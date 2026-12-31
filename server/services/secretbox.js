'use strict';
/**
 * secretbox.js — 让 cvs.ai.json 里不再出现明文密钥
 *
 * 为什么要这个文件：
 *   面板一旦把 key 存进 cvs.ai.json，那个文件就是明文的——任何能读这台机器的人
 *   直接拿走就能用你的额度。这不是"安全问题以后再说"，是已经发生的事故面。
 *
 * 做的是什么（说清楚，别夸大）：
 *   · 用**本机绑定**的密钥做 AES-256-GCM 加密：种子取 hostname/platform/arch/用户名。
 *     同一台机器、同一个用户能解开；把文件拷到别的机器上解不开（这正是我们要的）。
 *   · 这不是硬件级密钥库，属于"防随手读走"，不是"防有权限的人逆向"。诚实标注为 `enc:v1`。
 *
 * 一条规矩：解不开就当没配（返回空），绝不因为解不开就崩，也绝不回退到明文。
 */
const crypto = require('crypto');
const os = require('os');

const PREFIX = 'enc:v1:';

function machineKey() {
  const seed = [os.hostname(), os.platform(), os.arch(), process.env.USERNAME || process.env.USER || ''].join('|');
  return crypto.createHash('sha256').update('cvs.aisecret.' + seed).digest();
}

function encrypt(plain) {
  const s = String(plain || '');
  if (!s) return '';
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', machineKey(), iv);
  const ct = Buffer.concat([c.update(s, 'utf8'), c.final()]);
  return PREFIX + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}

function decrypt(blob) {
  const s = String(blob || '');
  if (!s.startsWith(PREFIX)) return '';
  try {
    const buf = Buffer.from(s.slice(PREFIX.length), 'base64');
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const ct = buf.subarray(28);
    const d = crypto.createDecipheriv('aes-256-gcm', machineKey(), iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
  } catch (_) {
    // 换机器 / 换用户 / 文件被改：一律当没配，不崩
    return '';
  }
}

const isEnc = (v) => String(v || '').startsWith(PREFIX);

module.exports = { encrypt, decrypt, isEnc };
