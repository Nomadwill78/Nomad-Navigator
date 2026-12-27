import { evaluateSeats } from '../lib/plans';
import { USER_ROLES, type UserRole } from '../../types';
import { FieldValue, type Firestore } from 'firebase-admin/firestore';
import type { BillingIssue, BillingRecord, BillingStore, ClaimResult } from './billing';

/**
 * The database side of billing and membership, using the Admin SDK (which is how the server is allowed
 * to write things the browser can never write: the billing document, event records, the member counter).
 */

/** An event stuck "processing" for longer than this is assumed to have died, and may be taken over. */
export const EVENT_STALE_AFTER_MS = 2 * 60_000;

const billingRef = (db: Firestore, orgId: string) => db.doc(`organizations/${orgId}/billing/subscription`);

export function createFirestoreBillingStore(db: Firestore, now: () => number = Date.now): BillingStore {
  return {
    async getBilling(orgId) {
      const snap = await billingRef(db, orgId).get();
      return snap.exists ? (snap.data() as BillingRecord) : null;
    },

    async setBilling(orgId, patch) {
      await billingRef(db, orgId).set({ ...patch, updatedAt: new Date(now()).toISOString() }, { merge: true });
    },

    // One transaction decides who holds the organization's subscription, so two checkouts finishing at the
    // same moment cannot both win.
    async adoptSubscription(orgId, subscriptionId, patch, isRecordedLive) {
      return db.runTransaction(async (tx) => {
        const ref = billingRef(db, orgId);
        const snap = await tx.get(ref);
        const held = snap.exists ? (snap.data() as BillingRecord).stripeSubscriptionId : undefined;
        if (held && held !== subscriptionId && (await isRecordedLive(held))) {
          return { applied: false as const, heldBy: held };
        }
        tx.set(ref, { ...patch, updatedAt: new Date(now()).toISOString() }, { merge: true });
        return { applied: true as const };
      });
    },

    async recordIssue(orgId, issue: BillingIssue) {
      await db.collection(`organizations/${orgId}/billingIssues`).add({ ...issue, at: new Date(now()).toISOString() });
    },

    // Event ledger: the document's existence is the lock.
    async claimEvent(eventId, type): Promise<ClaimResult> {
      return db.runTransaction(async (tx) => {
        const ref = db.doc(`stripeEvents/${eventId}`);
        const snap = await tx.get(ref);
        const startedAt = new Date(now()).toISOString();
        if (!snap.exists) {
          tx.set(ref, { type, status: 'processing', startedAt });
          return 'new';
        }
        const data = snap.data() as { status: string; startedAt?: string };
        if (data.status === 'done') return 'duplicate';
        const age = now() - (data.startedAt ? Date.parse(data.startedAt) : 0);
        if (data.status === 'failed' || age > EVENT_STALE_AFTER_MS) {
          tx.set(ref, { type, status: 'processing', startedAt, retriedFrom: data.status }, { merge: true });
          return 'new';
        }
        return 'in_progress';
      });
    },
    async finishEvent(eventId, outcome) {
      await db.doc(`stripeEvents/${eventId}`).set({ status: 'done', outcome, finishedAt: new Date(now()).toISOString() }, { merge: true });
    },
    async failEvent(eventId, error) {
      await db.doc(`stripeEvents/${eventId}`).set({ status: 'failed', error: error.slice(0, 500), failedAt: new Date(now()).toISOString() }, { merge: true });
    },

    async countMembers(orgId) {
      return (await db.collection(`organizations/${orgId}/members`).select().get()).size;
    },

    async countPendingInvitations(orgId) {
      return (await db.collection('invitations').where('orgId', '==', orgId).where('status', '==', 'pending').select().get()).size;
    },
  };
}

// --- Membership -------------------------------------------------------------------------------

export class MemberError extends Error {
  constructor(public code: 'NOT_FOUND' | 'SELF' | 'OWNER', message: string, public httpStatus = 409) {
    super(message);
    this.name = 'MemberError';
  }
}

/**
 * Removes a member and sets memberCount to the TRUE number of members, in one transaction. Recounting (rather than
 * subtracting 1) means a counter that was ever wrong is put right by the next removal.
 */
export async function removeMemberAndRecount(db: Firestore, args: { orgId: string; userId: string; requesterUid: string }): Promise<{ memberCount: number }> {
  const { orgId, userId, requesterUid } = args;
  if (userId === requesterUid) throw new MemberError('SELF', 'You cannot remove yourself. Ask another administrator.');
  return db.runTransaction(async (tx) => {
    const orgRef = db.doc(`organizations/${orgId}`);
    const orgSnap = await tx.get(orgRef);
    if (!orgSnap.exists) throw new MemberError('NOT_FOUND', 'That organization does not exist.', 404);
    if (orgSnap.data()!.creatorId === userId) throw new MemberError('OWNER', 'The organization owner cannot be removed.');
    const membersSnap = await tx.get(db.collection(`organizations/${orgId}/members`));
    const target = membersSnap.docs.find((d) => d.id === userId);
    if (!target) throw new MemberError('NOT_FOUND', 'That person is not a member of this organization.', 404);

    const remaining = membersSnap.size - 1;
    const profileRef = db.doc(`users/${userId}`);
    const profileSnap = await tx.get(profileRef);

    tx.delete(target.ref);
    tx.update(orgRef, { memberCount: remaining });
    // Point the removed person's profile away from the organization so they are not left looking at one they cannot open.
    if (profileSnap.exists && profileSnap.data()!.currentOrgId === orgId) {
      tx.update(profileRef, { currentOrgId: FieldValue.delete() });
    }
    return { memberCount: remaining };
  });
}

/** Sets memberCount to the true number of members. Safe to run any time; returns what it found. */
export async function reconcileMemberCount(db: Firestore, orgId: string): Promise<{ before: number | undefined; after: number }> {
  return db.runTransaction(async (tx) => {
    const orgRef = db.doc(`organizations/${orgId}`);
    const orgSnap = await tx.get(orgRef);
    if (!orgSnap.exists) throw new MemberError('NOT_FOUND', 'That organization does not exist.', 404);
    const members = await tx.get(db.collection(`organizations/${orgId}/members`));
    const before = orgSnap.data()!.memberCount as number | undefined;
    if (before !== members.size) tx.update(orgRef, { memberCount: members.size });
    return { before, after: members.size };
  });
}

/**
 * Revokes a pending invitation and sets pendingInviteCount to the TRUE number of remaining
 * pending invitations, in one transaction. Recounting (rather than subtracting 1) means a
 * counter that was ever wrong is put right by the next revocation. Runs on the server via
 * the Admin SDK, so clients never decrement the counter directly (see firestore.rules).
 */
export async function revokeInvitationAndRecount(
  db: Firestore,
  args: { orgId: string; inviteEmail: string; requesterUid: string }
): Promise<{ pendingInviteCount: number }> {
  const { orgId, inviteEmail, requesterUid } = args;
  const normalizedEmail = inviteEmail.toLowerCase();
  return db.runTransaction(async (tx) => {
    const orgRef = db.doc(`organizations/${orgId}`);
    const orgSnap = await tx.get(orgRef);
    if (!orgSnap.exists) throw new MemberError('NOT_FOUND', 'That organization does not exist.', 404);
    // Only an admin of this organization may revoke its invitations.
    const requesterSnap = await tx.get(db.doc(`organizations/${orgId}/members/${requesterUid}`));
    if (!requesterSnap.exists || requesterSnap.data()!.role !== 'admin') {
      throw new MemberError('NOT_FOUND', 'You do not have permission to revoke invitations for this organization.', 403);
    }
    const inviteRef = db.doc(`invitations/${normalizedEmail}`);
    const inviteSnap = await tx.get(inviteRef);
    if (!inviteSnap.exists || inviteSnap.data()!.orgId !== orgId || inviteSnap.data()!.status !== 'pending') {
      throw new MemberError('NOT_FOUND', 'That invitation no longer exists.', 404);
    }
    const pendingSnap = await tx.get(
      db.collection('invitations').where('orgId', '==', orgId).where('status', '==', 'pending')
    );
    // The invitation being revoked is still counted in pendingSnap, so subtract 1.
    const remaining = pendingSnap.size - 1;
    tx.delete(inviteRef);
    tx.update(orgRef, { pendingInviteCount: remaining });
    return { pendingInviteCount: remaining };
  });
}

/** Server-only reservation; reconcile legacy counters from actual records. */
export async function reserveInvitation(db: Firestore, args: { orgId: string; email: string; role: UserRole; requesterUid: string }) {
  const { orgId, requesterUid, role } = args;
  const email = args.email.trim().toLowerCase();
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(orgId) || !/^[^\s@/]+@[^\s@/]+\.[^\s@/]+$/.test(email) || email.length >= 200 || !USER_ROLES.includes(role)) {
    throw new MemberError('NOT_FOUND', 'Invalid invitation details.', 400);
  }
  return db.runTransaction(async tx => {
    const orgRef = db.doc(`organizations/${orgId}`);
    const inviteRef = db.doc(`invitations/${email}`);
    const [org, admin, billing, existing, members, pending] = await Promise.all([
      tx.get(orgRef), tx.get(orgRef.collection('members').doc(requesterUid)),
      tx.get(orgRef.collection('billing').doc('subscription')), tx.get(inviteRef),
      tx.get(orgRef.collection('members')),
      tx.get(db.collection('invitations').where('orgId','==',orgId).where('status','==','pending'))
    ]);
    if (!org.exists || admin.data()?.role !== 'admin') throw new MemberError('NOT_FOUND', 'Administrator access required.', 403);
    if (existing.exists || members.docs.some(m => String(m.data().email).toLowerCase() === email)) throw new MemberError('NOT_FOUND', 'That address already has an invitation or membership.', 409);
    const seats = evaluateSeats({plan: billing.data()?.plan ?? 'trial', status: billing.data()?.status ?? 'trialing', members: members.size, pendingInvites: pending.size});
    if (!seats.canAdd) throw new MemberError('NOT_FOUND', seats.message, 409);
    tx.create(inviteRef, { email, orgId, orgName: org.data()!.name, role, invitedBy: requesterUid, invitedByEmail: admin.data()!.email, status: 'pending', createdAt: new Date().toISOString() });
    tx.update(orgRef, {memberCount: members.size, pendingInviteCount: pending.size + 1});
    return {pendingInviteCount: pending.size + 1};
  });
}
