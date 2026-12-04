import { appendFile } from "node:fs/promises";
import type { BotContext, TelegramUpdate, UpdateMiddleware } from "./types.js";

export type AuditDecision = "allowed" | "blocked";

export interface AuditEntry {
  readonly at: string;
  readonly principal: string;
  readonly action: string;
  readonly decision: AuditDecision;
}

export interface AuditLogOptions {
  /** Optional append-only TSV path. New files are created with mode 0600. */
  path?: string;
  /** Maximum in-memory entries; defaults to 10,000 when omitted or non-positive. */
  maxEntries?: number;
  /** Injectable UTC clock for deterministic tests. */
  now?: () => Date;
}

/** Bounded in-memory audit snapshot with optional serialized append-only TSV output. */
export class AuditLog {
  private entries: AuditEntry[] = [];
  private serial = Promise.resolve();
  private readonly maxEntries: number;
  private readonly now: () => Date;

  constructor(readonly options: AuditLogOptions = {}) {
    this.maxEntries =
      Number.isSafeInteger(options.maxEntries) && options.maxEntries! > 0
        ? options.maxEntries!
        : 10_000;
    this.now = options.now ?? (() => new Date());
  }

  async record(
    principal: string,
    action: string,
    decision: AuditDecision,
  ): Promise<void> {
    const entry: AuditEntry = Object.freeze({
      at: this.now().toISOString(),
      principal: sanitize(principal),
      action: sanitize(action),
      decision,
    });
    this.entries.push(entry);
    if (this.entries.length > this.maxEntries)
      this.entries = this.entries.slice(-this.maxEntries);

    if (!this.options.path) return;
    const line = `${entry.principal}\t${entry.action}\t${entry.decision}\t${entry.at}\n`;
    const write = this.serial.then(() =>
      appendFile(this.options.path!, line, {
        encoding: "utf8",
        mode: 0o600,
        flag: "a",
      }),
    );
    this.serial = write.catch(() => undefined);
    await write;
  }

  snapshot(): AuditEntry[] {
    return this.entries.map((entry) => ({ ...entry }));
  }
}

export type AclPolicy = (
  principal: string,
  action: string,
  payload: Uint8Array,
) => boolean | Promise<boolean>;

/**
 * Application-level capability ACL. Grants are authoritative; an optional policy
 * can deny a grant but cannot create one. Audit persistence errors fail closed.
 */
export class ACL {
  private readonly grants = new Map<string, Set<string>>();
  audit: AuditLog | undefined = new AuditLog();
  policy?: AclPolicy;

  grant(principal: string, action: string): void {
    if (!principal || !action)
      throw new TypeError("principal and action are required");
    let actions = this.grants.get(principal);
    if (!actions) {
      actions = new Set();
      this.grants.set(principal, actions);
    }
    actions.add(action);
  }

  revoke(principal: string, action: string): boolean {
    const actions = this.grants.get(principal);
    if (!actions) return false;
    const removed = actions.delete(action);
    if (actions.size === 0) this.grants.delete(principal);
    return removed;
  }

  async check(principal: string, action: string): Promise<boolean> {
    const [allowed] = await this.checkWithError(principal, action);
    return allowed;
  }

  async checkWithError(
    principal: string,
    action: string,
  ): Promise<[allowed: boolean, error?: Error]> {
    const allowed = this.grants.get(principal)?.has(action) ?? false;
    try {
      await this.audit?.record(
        principal,
        action,
        allowed ? "allowed" : "blocked",
      );
    } catch (error) {
      return [false, asError(error)];
    }
    return [allowed];
  }

  async checkWithPayloadError(
    principal: string,
    action: string,
    payload: Uint8Array,
  ): Promise<[allowed: boolean, error?: Error]> {
    let allowed = this.grants.get(principal)?.has(action) ?? false;
    let policyError: Error | undefined;
    if (allowed && this.policy) {
      try {
        allowed = await this.policy(principal, action, payload);
      } catch (error) {
        allowed = false;
        policyError = asError(error);
      }
    }
    try {
      await this.audit?.record(
        principal,
        action,
        allowed ? "allowed" : "blocked",
      );
    } catch (error) {
      return [false, asError(error)];
    }
    return policyError ? [false, policyError] : [allowed];
  }
}

export interface AclMiddlewareOptions {
  principal: (
    update: TelegramUpdate,
    context: BotContext,
  ) => string | undefined | Promise<string | undefined>;
  action: (
    update: TelegramUpdate,
    context: BotContext,
  ) => string | undefined | Promise<string | undefined>;
}

/** Adapt an ACL into the runtime's pre-enqueue middleware boundary. */
export function createAclMiddleware(
  acl: ACL,
  options: AclMiddlewareOptions,
): UpdateMiddleware {
  return async (update, context) => {
    try {
      const [principal, action] = await Promise.all([
        options.principal(update, context),
        options.action(update, context),
      ]);
      if (!principal || !action)
        return { allow: false, reason: "missing ACL principal or action" };
      const payload = new TextEncoder().encode(JSON.stringify(update));
      const [allow] = await acl.checkWithPayloadError(
        principal,
        action,
        payload,
      );
      return allow
        ? { allow: true }
        : { allow: false, reason: "ACL denied or audit failed" };
    } catch {
      return { allow: false, reason: "ACL evaluation failed" };
    }
  };
}

function sanitize(value: string): string {
  return String(value).replace(/[\u0000-\u001f\u007f]/g, " ");
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
