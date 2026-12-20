import { Lease, TabId } from "../protocol";

export class TabLeaseManager {
  private leases = new Map<TabId, Lease>();
  /**
   * Leases carried over from a daemon this one replaced (the takeover
   * handoff), not yet held: one holds its tab only once its session
   * resubscribes (`activate`). Until then it blocks nobody — a claim by
   * another session drops it — and it is invisible to `get`/`all`.
   */
  private carried = new Map<TabId, Lease>();

  /** Park a lease carried over from the replaced daemon. */
  carry(lease: Lease): void {
    if (!this.leases.has(lease.tabId)) this.carried.set(lease.tabId, lease);
  }

  /** A session resubscribed: its carried leases hold their tabs again. */
  activate(sessionId: string): Lease[] {
    const out: Lease[] = [];
    for (const [tabId, lease] of [...this.carried]) {
      if (lease.sessionId !== sessionId) continue;
      this.carried.delete(tabId);
      if (this.leases.has(tabId)) continue;
      this.leases.set(tabId, lease);
      out.push(lease);
    }
    return out;
  }

  get(tabId: TabId): Lease | undefined {
    return this.leases.get(tabId);
  }

  heldBy(sessionId: string): TabId[] {
    const out: TabId[] = [];
    for (const [tabId, lease] of this.leases) {
      if (lease.sessionId === sessionId) out.push(tabId);
    }
    return out;
  }

  claim(
    tabId: TabId,
    sessionId: string,
    agentLabel?: string,
    opts: { force?: boolean; reason?: string } = {},
  ): { ok: true; previous?: Lease } | { ok: false; held: Lease } {
    // A carried lease not yet resumed by its session never blocks a claim.
    this.carried.delete(tabId);
    const existing = this.leases.get(tabId);
    if (existing && existing.sessionId !== sessionId && !opts.force) {
      return { ok: false, held: existing };
    }
    const previous =
      existing && existing.sessionId !== sessionId ? existing : undefined;
    this.leases.set(tabId, {
      tabId,
      sessionId,
      agentLabel,
      claimedAt: Date.now(),
      reason: opts.reason,
    });
    return { ok: true, previous };
  }

  /** Put back a lease taken over by a claim that was then refused. */
  restore(lease: Lease): void {
    this.leases.set(lease.tabId, lease);
  }

  release(tabId: TabId, sessionId: string): boolean {
    const lease = this.leases.get(tabId);
    if (!lease || lease.sessionId !== sessionId) return false;
    return this.leases.delete(tabId);
  }

  releaseAll(sessionId: string): TabId[] {
    for (const [tabId, lease] of [...this.carried])
      if (lease.sessionId === sessionId) this.carried.delete(tabId);
    const released: TabId[] = [];
    for (const [tabId, lease] of [...this.leases]) {
      if (lease.sessionId === sessionId) {
        this.leases.delete(tabId);
        released.push(tabId);
      }
    }
    return released;
  }

  requireHolder(tabId: TabId, sessionId: string): Lease | null {
    const lease = this.leases.get(tabId);
    if (!lease || lease.sessionId !== sessionId) return null;
    return lease;
  }

  all(): Lease[] {
    return [...this.leases.values()];
  }

  /** Held and carried leases alike: what a takeover hands on. */
  allWithCarried(): Lease[] {
    return [...this.leases.values(), ...this.carried.values()];
  }

  dropTab(tabId: TabId): Lease | undefined {
    this.carried.delete(tabId);
    const lease = this.leases.get(tabId);
    this.leases.delete(tabId);
    return lease;
  }
}
