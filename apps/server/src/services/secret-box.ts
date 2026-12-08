import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export class SecretBox {
  private key: Buffer | null = null;

  constructor(private readonly dataDir: string) {}

  private keyPath(): string {
    return join(this.dataDir, ".secrets-key");
  }

  private getKey(): Buffer {
    if (this.key) return this.key;
    const path = this.keyPath();
    if (existsSync(path)) {
      this.key = readFileSync(path);
      if (this.key.length !== 32) throw new Error("Invalid local secret key file.");
      try {
        chmodSync(path, 0o600);
      } catch {
        /* best effort */
      }
      return this.key;
    }
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const key = randomBytes(32);
    writeFileSync(path, key, { mode: 0o600 });
    try {
      chmodSync(path, 0o600);
    } catch {
      /* best effort */
    }
    this.key = key;
    return key;
  }

  encrypt(value: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.getKey(), iv);
    const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, encrypted]).toString("base64");
  }

  decrypt(value: string): string {
    const raw = Buffer.from(value, "base64");
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const encrypted = raw.subarray(28);
    const decipher = createDecipheriv("aes-256-gcm", this.getKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
  }
}
