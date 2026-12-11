"use strict";

const { parentPort, workerData } = require("worker_threads");
const nacl = require("./vendor/nacl.min.js");

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function b58encode(source) {
  const digits = [0];
  for (let i = 0; i < source.length; i += 1) {
    let carry = source[i];
    for (let j = 0; j < digits.length; j += 1) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let out = "";
  for (let k = 0; source[k] === 0 && k < source.length - 1; k += 1) out += "1";
  for (let q = digits.length - 1; q >= 0; q -= 1) out += ALPHABET[digits[q]];
  return out;
}

const wallets = [];
const createdAt = Date.now();
for (let i = 0; i < workerData.count; i += 1) {
  const pair = nacl.sign.keyPair();
  wallets.push({
    id: "w" + (workerData.startId + i),
    address: b58encode(pair.publicKey),
    secret: b58encode(pair.secretKey),
    createdAt
  });
}
parentPort.postMessage(wallets);
