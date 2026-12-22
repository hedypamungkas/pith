import { UnrecoverableError } from "bullmq";
import type { SessionCipher, StorageState } from "@use-pith/core";

/** An `EncryptedSessionBlob` in JSON form (job data is stored as JSON). */
export interface SealedSession {
  ciphertext: string;
  iv: string;
  authTag: string;
  keyVersion: number;
}

interface WithSession {
  storageState?: StorageState;
}

/** `T` as it is written to Redis: the session is encrypted, never plain. */
export type Sealed<T extends WithSession> = Omit<T, "storageState"> & {
  sealedSession?: SealedSession;
};

/** Encrypt the session in a job payload. Refuses to queue a session without a
 *  cipher, because BullMQ keeps job data in Redis after the job has finished. */
export function sealSession<T extends WithSession>(
  payload: T,
  cipher: SessionCipher | undefined,
): Sealed<T> {
  const { storageState, ...rest } = payload;
  if (!storageState) return rest;
  if (!cipher) {
    throw new Error(
      "BullMqJobQueue: queueing a job with `storageState` requires the `sessionCipher` " +
        "option, on both BullMqJobQueue and runWorkers.",
    );
  }
  const blob = cipher.encrypt(storageState);
  return {
    ...rest,
    sealedSession: {
      ciphertext: blob.ciphertext.toString("base64"),
      iv: blob.iv.toString("base64"),
      authTag: blob.authTag.toString("base64"),
      keyVersion: blob.keyVersion,
    },
  };
}

/** Reverse of {@link sealSession}, on the worker. A missing or wrong key cannot
 *  be fixed by retrying, so those failures are final. */
export function openSession<T extends WithSession>(
  payload: Sealed<T>,
  cipher: SessionCipher | undefined,
): T {
  const { sealedSession, ...rest } = payload;
  if (!sealedSession) return rest as unknown as T;
  if (!cipher) {
    throw new UnrecoverableError(
      "runWorkers: this job has an encrypted session but no `sessionCipher` is configured.",
    );
  }
  let storageState: StorageState;
  try {
    storageState = cipher.decrypt({
      ciphertext: Buffer.from(sealedSession.ciphertext, "base64"),
      iv: Buffer.from(sealedSession.iv, "base64"),
      authTag: Buffer.from(sealedSession.authTag, "base64"),
      keyVersion: sealedSession.keyVersion,
    });
  } catch {
    throw new UnrecoverableError(
      "runWorkers: the job's session could not be decrypted. Check that `sessionCipher` " +
        "has the same keys on the producer and the workers.",
    );
  }
  return { ...rest, storageState } as unknown as T;
}
