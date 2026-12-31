'use strict';
/** AI 配置共享读取：环境变量 > cvs.ai.json。供 routes/ai.js 与 services/agent.js 共用，避免循环依赖 */
const fs = require('fs');
const path = require('path');

const PROVIDERS = {
  // 汤元 5000：本机多模型网关（千问 / 元宝 / DS 等本地权重都在它后面），注意对话路径是 /v1/chat/completions
  tangyuan: { baseUrl: 'http://127.0.0.1:5000', path: '/v1/chat/completions', model: 'qwen2.5-coder:7b', note: '汤元 5000 入口（本机多模型：千问/元宝/DS/本地权重，免密钥走本机）' },
  hunyuan: { baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1', path: '/chat/completions', model: 'hunyuan-turbo', note: '腾讯混元（OpenAI 兼容模式）' },
  doubao: { baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', path: '/chat/completions', model: 'doubao-pro-32k', note: '豆包（火山方舟，model 填接入点 ID 或模型名）' },
  qwen: { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', path: '/chat/completions', model: 'qwen-turbo', note: '通义千问（OpenAI 兼容模式）' },
  deepseek: { baseUrl: 'https://api.deepseek.com/v1', path: '/chat/completions', model: 'deepseek-chat' },
  moonshot: { baseUrl: 'https://api.moonshot.cn/v1', path: '/chat/completions', model: 'moonshot-v1-8k' },
  openai: { baseUrl: 'https://api.openai.com/v1', path: '/chat/completions', model: 'gpt-4o-mini' },
  ollama: { baseUrl: 'http://127.0.0.1:11434/v1', path: '/chat/completions', model: 'qwen2.5', note: '本机 Ollama，无需密钥' },
  lmstudio: { baseUrl: 'http://127.0.0.1:1234/v1', path: '/chat/completions', model: 'local-model', note: '本机 LM Studio' },
  vllm: { baseUrl: 'http://127.0.0.1:8000/v1', path: '/chat/completions', model: '', note: '本机 vLLM OpenAI Server' },
  llamacpp: { baseUrl: 'http://127.0.0.1:8080/v1', path: '/chat/completions', model: '', note: '本机 llama-server' },
  xinference: { baseUrl: 'http://127.0.0.1:9997/v1', path: '/chat/completions', model: '', note: '本机 Xinference' },
  oneapi: { baseUrl: 'http://127.0.0.1:3000/v1', path: '/chat/completions', model: '', note: '本机 OneAPI/NewAPI 中转' },
  custom: { baseUrl: '', path: '/chat/completions', model: '', note: '任意 OpenAI 兼容端点' },
};

function loadConf() {
  const env = process.env;
  let file = {};
  // 找配置的目录顺序：
  //   设了 CVS_CONFIG_DIR → 只认它（测试与多实例隔离要用"只看这里"，不能被别处的配置串味）
  //   否则 → 可写数据目录（exe 是 %LOCALAPPDATA%\CodeVision，源码运行是工程根）> 工程根 > cwd
  // 加 dataDir 是为了让「AI 中枢」面板存下的 cvs.ai.json 在打包成 exe 后也真的生效。
  const paths = require('../paths');
  const dirs = env.CVS_CONFIG_DIR ? [env.CVS_CONFIG_DIR] : [paths.dataDir(), path.join(__dirname, '..', '..'), process.cwd()];
  for (const d of dirs.filter(Boolean)) {
    try { file = JSON.parse(fs.readFileSync(path.join(d, 'cvs.ai.json'), 'utf8')); break; } catch (_) {}
  }
  // 密钥两种存法：apiKeyEnc（本机绑定加密，优先）/ apiKey（旧版明文，兼容读一次）
  let fileKey = '';
  if (file.apiKeyEnc) { try { fileKey = require('../services/secretbox').decrypt(file.apiKeyEnc); } catch (_) { fileKey = ''; } }
  if (!fileKey && file.apiKey && !file.keyRef) fileKey = file.apiKey;
  // 网关（汤元）的 key 不抄进配置文件：存的是引用，用的时候现读它自己那份 api_keys.json
  if (!fileKey && file.keyRef === 'gateway:tangyuan') {
    try { fileKey = require('../integrations/lines').keyOf('tangyuan') || ''; } catch (_) { fileKey = ''; }
  }
  const p = Object.assign({}, PROVIDERS[file.provider || env.CVS_AI_PROVIDER || 'hunyuan'], file, {
    apiKey: env.CVS_AI_API_KEY || env.HUNYUAN_API_KEY || env.DOUBAO_API_KEY || env.DASHSCOPE_API_KEY || fileKey || '',
  });
  if (env.CVS_AI_BASE_URL) p.baseUrl = env.CVS_AI_BASE_URL;
  if (env.CVS_AI_MODEL) p.model = env.CVS_AI_MODEL;
  if (env.CVS_AI_PATH) p.path = env.CVS_AI_PATH;
  return p;
}

module.exports = { PROVIDERS, loadConf };
