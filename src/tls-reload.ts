import { readFile, stat } from "node:fs/promises";
import type { TlsOptions } from "node:tls";

export interface SecureContextServer {
  setSecureContext(options: TlsOptions): void;
}

/** Opt-in interval poller. Failed stats/loads leave timestamps and active context untouched. */
export class TlsCertificateReloader {
  private timer?: NodeJS.Timeout;
  private busy = false;
  private certMtime: number;
  private keyMtime: number;

  private constructor(
    private readonly server: SecureContextServer,
    private readonly tls: {
      cert: string;
      key: string;
      ca?: string;
      requestCert?: boolean;
    },
    certMtime: number,
    keyMtime: number,
  ) {
    this.certMtime = certMtime;
    this.keyMtime = keyMtime;
  }

  static async start(
    server: SecureContextServer,
    tls: {
      cert: string;
      key: string;
      ca?: string;
      requestCert?: boolean;
    },
    intervalMs: number,
  ): Promise<TlsCertificateReloader> {
    const [cert, key] = await Promise.all([stat(tls.cert), stat(tls.key)]);
    const reloader = new TlsCertificateReloader(
      server,
      tls,
      cert.mtimeMs,
      key.mtimeMs,
    );
    reloader.timer = setInterval(() => void reloader.check(), intervalMs);
    reloader.timer.unref();
    return reloader;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private async check(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const [certInfo, keyInfo] = await Promise.all([
        stat(this.tls.cert),
        stat(this.tls.key),
      ]);
      if (
        certInfo.mtimeMs === this.certMtime &&
        keyInfo.mtimeMs === this.keyMtime
      )
        return;

      const [cert, key, ca] = await Promise.all([
        readFile(this.tls.cert),
        readFile(this.tls.key),
        this.tls.ca ? readFile(this.tls.ca) : Promise.resolve(undefined),
      ]);
      // Node builds and validates the replacement context before it becomes active.
      this.server.setSecureContext({
        cert,
        key,
        ca,
        requestCert: this.tls.requestCert,
        rejectUnauthorized: this.tls.requestCert,
      });
      this.certMtime = certInfo.mtimeMs;
      this.keyMtime = keyInfo.mtimeMs;
    } catch {
      // Retain the last successfully installed context. Retry on the next poll.
    } finally {
      this.busy = false;
    }
  }
}
