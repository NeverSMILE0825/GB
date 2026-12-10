(function (root) {
  const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  const BASE = 58;
  const MAP = new Uint8Array(128).fill(255);
  for (let i = 0; i < ALPHABET.length; i += 1) MAP[ALPHABET.charCodeAt(i)] = i;

  function base58Encode(source) {
    if (source.length === 0) return "";
    const digits = [0];
    for (let i = 0; i < source.length; i += 1) {
      let carry = source[i];
      for (let j = 0; j < digits.length; j += 1) {
        carry += digits[j] << 8;
        digits[j] = carry % BASE;
        carry = (carry / BASE) | 0;
      }
      while (carry > 0) {
        digits.push(carry % BASE);
        carry = (carry / BASE) | 0;
      }
    }
    let string = "";
    for (let k = 0; source[k] === 0 && k < source.length - 1; k += 1) string += ALPHABET[0];
    for (let q = digits.length - 1; q >= 0; q -= 1) string += ALPHABET[digits[q]];
    return string;
  }

  function base58Decode(string) {
    if (typeof string !== "string" || string.length === 0) {
      throw new Error("Address is empty.");
    }
    const bytes = [0];
    for (let i = 0; i < string.length; i += 1) {
      const code = string.charCodeAt(i);
      const value = code < 128 ? MAP[code] : 255;
      if (value === 255) throw new Error("Address has a character base58 does not use.");
      let carry = value;
      for (let j = 0; j < bytes.length; j += 1) {
        carry += bytes[j] * BASE;
        bytes[j] = carry & 0xff;
        carry >>= 8;
      }
      while (carry > 0) {
        bytes.push(carry & 0xff);
        carry >>= 8;
      }
    }
    for (let k = 0; string[k] === "1" && k < string.length - 1; k += 1) bytes.push(0);
    return Uint8Array.from(bytes.reverse());
  }

  root.base58Encode = base58Encode;
  root.base58Decode = base58Decode;
})(typeof globalThis !== "undefined" ? globalThis : this);
