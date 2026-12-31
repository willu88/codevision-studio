'use strict';
const path = require('path');
const MAP = {
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascriptreact',
  '.ts': 'typescript', '.tsx': 'typescriptreact', '.vue': 'vue', '.html': 'html', '.htm': 'html',
  '.css': 'css', '.less': 'less', '.scss': 'scss', '.sass': 'sass', '.json': 'json',
  '.md': 'markdown', '.svg': 'svg', '.xml': 'xml', '.yaml': 'yaml', '.yml': 'yaml',
  '.py': 'python', '.go': 'go', '.rs': 'rust', '.java': 'java', '.c': 'c', '.h': 'c',
  '.cpp': 'cpp', '.cc': 'cpp', '.cs': 'csharp', '.php': 'php', '.rb': 'ruby',
  '.sh': 'shellscript', '.sql': 'sql', '.graphql': 'graphql', '.toml': 'toml',
};
function fromPath(p) { return MAP[String(p).toLowerCase().split('?')[0].match(/\.[^.]+$/)?.[0] || ''] || 'plaintext'; }
module.exports = { fromPath, MAP };
