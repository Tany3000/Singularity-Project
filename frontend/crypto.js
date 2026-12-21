/**
 * Zero-Knowledge Client-Side Encryption (AES-256-GCM + PBKDF2-SHA256)
 *
 * Files and medical notes are encrypted ENTIRELY in the browser before
 * uploading to the backend. If the server database is breached, attackers
 * only see unreadable Base64 ciphertext, IV, and random salt.
 */

window.VaultCrypto = (() => {
  const ITERATIONS = 120000;

  function bufToB64(buf) {
    const bytes = new Uint8Array(buf);
    let binary = "";
    for (let i = 0; i < bytes.byteLength; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
  }

  function b64ToBuf(b64) {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes.buffer;
  }

  async function deriveKey(passphrase, saltBytes) {
    const enc = new TextEncoder();
    const keyMaterial = await crypto.subtle.importKey(
      "raw",
      enc.encode(passphrase),
      "PBKDF2",
      false,
      ["deriveKey"]
    );
    return crypto.subtle.deriveKey(
      {
        name: "PBKDF2",
        salt: saltBytes,
        iterations: ITERATIONS,
        hash: "SHA-256",
      },
      keyMaterial,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
  }

  async function encryptPayload(payloadObj, passphrase) {
    if (!passphrase || passphrase.length < 4) {
      throw new Error("Please enter a passphrase of at least 4 characters.");
    }
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveKey(passphrase, salt);
    const enc = new TextEncoder();
    const plaintextBytes = enc.encode(JSON.stringify(payloadObj));

    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      key,
      plaintextBytes
    );

    return {
      cipher: "AES-256-GCM",
      kdf: `PBKDF2-SHA256-${ITERATIONS}`,
      salt_b64: bufToB64(salt),
      iv_b64: bufToB64(iv),
      ciphertext_b64: bufToB64(ciphertext),
    };
  }

  async function decryptPayload(encryptedRecord, passphrase) {
    const salt = new Uint8Array(b64ToBuf(encryptedRecord.salt_b64));
    const iv = new Uint8Array(b64ToBuf(encryptedRecord.iv_b64));
    const ciphertext = b64ToBuf(encryptedRecord.ciphertext_b64);
    const key = await deriveKey(passphrase, salt);

    const decryptedBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv },
      key,
      ciphertext
    );
    const dec = new TextDecoder();
    return JSON.parse(dec.decode(decryptedBuf));
  }

  return { encryptPayload, decryptPayload };
})();
