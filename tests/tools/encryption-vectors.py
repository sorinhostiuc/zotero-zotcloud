"""Known answers for tests/unit/crypto-format.test.ts, made without any code of
ZotCloud: Python's hashlib/hmac and the `cryptography` package, from the format
description in src/modules/crypto/format.ts. Prints the JSON of the fixture."""
import base64, hashlib, hmac, json, unicodedata
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

CHUNK = 1024 * 1024
b64 = lambda b: base64.b64encode(b).decode()
b64url = lambda b: base64.urlsafe_b64encode(b).decode().rstrip("=")

def hkdf(ikm, salt, info, n=32):
    prk = hmac.new(salt, ikm, hashlib.sha256).digest()
    return hmac.new(prk, info + b"\x01", hashlib.sha256).digest()[:n]

passphrase = "corect cal baterie agraf\u0103 \ufb01n"   # a composed letter and a ligature
folder_id, salt, iterations = bytes(range(16)), bytes(range(100, 132)), 600000
root = hashlib.pbkdf2_hmac("sha256", unicodedata.normalize("NFKC", passphrase).encode(), salt, iterations)
key = {p: hkdf(root, folder_id, b"zotcloud/v1/" + p.encode()) for p in ("content", "name-mac", "name-enc", "check")}

params = json.dumps(["zotcloud-encryption", 1, b64(folder_id), "PBKDF2-SHA-256", b64(salt), iterations], separators=(",", ":"))
header = json.dumps({
    "format": "zotcloud-encryption", "version": 1, "folderId": b64(folder_id),
    "kdf": {"name": "PBKDF2-SHA-256", "salt": b64(salt), "iterations": iterations},
    "check": b64(hmac.new(key["check"], params.encode(), hashlib.sha256).digest()),
})

def name(parent, text, size):
    padded = (text.encode() + b"\x80").ljust(size, b"\0")
    tag = hmac.new(key["name-mac"], parent.encode() + b"\0" + padded, hashlib.sha256).digest()[:16]
    c = Cipher(algorithms.AES(key["name-enc"]), modes.CTR(tag)).encryptor()
    return b64url(tag + c.update(padded) + c.finalize())

def obj(path, seq, content, osalt, nonce):
    head = b"ZCLENC\0\x01" + osalt + nonce
    k = AESGCM(hkdf(key["content"], osalt, b"zotcloud/v1/object"))
    payload = seq.to_bytes(8, "big") + len(content).to_bytes(8, "big") + content
    parts = [payload[i:i + CHUNK] for i in range(0, len(payload), CHUNK)]
    out = head
    for i, part in enumerate(parts):
        iv = nonce[:8] + (int.from_bytes(nonce[8:], "big") ^ i).to_bytes(4, "big")
        aad = b"zotcloud/v1/chunk\0" + folder_id + i.to_bytes(4, "big") + bytes([i == len(parts) - 1]) + head + path.encode()
        out += k.encrypt(iv, part, aad)
    return out

small = "Introducere \u0219i metode".encode()
large = bytes((i * 7 + i // 251) % 256 for i in range(2 * CHUNK + 1000))
nonce = bytes(range(200, 208)) + b"\xff\xff\xff\xfe"
print(json.dumps({
    "passphrase": passphrase, "header": header,
    "names": [
        {"parent": "", "name": "manifest.json", "stored": name("", "manifest.json", 80)},
        {"parent": "attachments", "name": "_manifest.json", "stored": name("attachments", "_manifest.json", 80)},
        {"parent": "attachments/\u0218tefan", "name": "a" * 80 + ".pdf", "stored": name("attachments/\u0218tefan", "a" * 80 + ".pdf", 112)},
    ],
    "small": {"path": "attachments/x.pdf", "sequence": 1766750000123, "content": b64(small),
              "stored": b64(obj("attachments/x.pdf", 1766750000123, small, bytes(range(32)), nonce))},
    "large": {"path": "attachments/\u0219.pdf", "sequence": 0, "sha256": hashlib.sha256(large).hexdigest(),
              "storedSha256": hashlib.sha256(obj("attachments/\u0219.pdf", 0, large, bytes(range(32, 64)), nonce)).hexdigest()},
}, indent=1))
