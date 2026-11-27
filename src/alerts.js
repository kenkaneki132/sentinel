// Alert queue: deduplicates rule events into incidents, applies cooldowns, and keeps an audit log
// of operator actions (acknowledge / dismiss / escalate).

const SEVERITY_RANK = { critical: 3, high: 2, medium: 1, low: 0 };

export class AlertManager {
  constructor({ cooldownMs = 30000, maxLog = 500 } = {}) {
    this.cooldownMs = cooldownMs;
    this.maxLog = maxLog;
    this.alerts = [];       // newest first
    this.log = [];          // audit trail
    this.lastFired = new Map();
    this.seq = 1;
  }

  /** Converts rule events into alerts. Returns newly created alerts. */
  ingest(events, { camera, t, snapshot = null }) {
    const created = [];
    for (const e of events) {
      const key = `${camera}|${e.rule}|${e.trackId ?? '-'}|${e.zoneId ?? '-'}`;
      const open = this.alerts.find((a) => a.key === key && a.status === 'open');
      if (open) { open.lastSeen = t; open.count++; open.message = e.message; continue; }
      const last = this.lastFired.get(key);
      if (last != null && t - last < this.cooldownMs) continue;     // recently closed → don't re-alert yet
      const alert = { id: this.seq++, key, camera, ...e, status: 'open', createdAt: t, lastSeen: t, count: 1, snapshot };
      this.alerts.unshift(alert);
      this.lastFired.set(key, t);
      this.audit('created', alert, t);
      created.push(alert);
    }
    return created;
  }

  act(id, action, t, note = '') {
    const a = this.alerts.find((x) => x.id === id);
    if (!a || (a.status !== 'open' && action !== 'reopen')) return null;
    const status = { acknowledge: 'acknowledged', dismiss: 'dismissed', escalate: 'escalated', reopen: 'open' }[action];
    if (!status) throw new Error(`Unknown action ${action}`);
    a.status = status;
    a.closedAt = status === 'open' ? undefined : t;
    if (status !== 'open') this.lastFired.set(a.key, t);   // cooldown starts when the operator closes it
    this.audit(action, a, t, note);
    return a;
  }

  /** Open alerts sorted by severity, then recency. */
  queue() {
    return this.alerts.filter((a) => a.status === 'open').sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || b.createdAt - a.createdAt);
  }

  stats() {
    const by = (k) => this.alerts.reduce((m, a) => ((m[a[k]] = (m[a[k]] || 0) + 1), m), {});
    return { total: this.alerts.length, open: this.queue().length, byRule: by('rule'), byStatus: by('status') };
  }

  audit(action, alert, t, note = '') {
    this.log.unshift({ t, action, alertId: alert.id, rule: alert.rule, camera: alert.camera, note });
    if (this.log.length > this.maxLog) this.log.pop();
  }

  exportJSON() {
    return JSON.stringify({ alerts: this.alerts.map(({ snapshot, ...a }) => a), log: this.log }, null, 2);
  }
}
