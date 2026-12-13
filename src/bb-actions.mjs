import { randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { basename, isAbsolute, resolve } from 'node:path';
import { BbError } from './bb.mjs';

const TTL = 30 * 60_000;
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

function readLocalFiles(filePaths) {
  if (!Array.isArray(filePaths) || filePaths.length < 1 || filePaths.length > 10) {
    throw new BbError('请提供 1–10 个本机文件路径。');
  }
  const files = [];
  const names = new Set();
  let totalBytes = 0;
  for (const raw of filePaths) {
    if (typeof raw !== 'string' || !raw.trim() || raw.trim().length > 500) {
      throw new BbError('文件路径格式无效。');
    }
    if (!isAbsolute(raw.trim()) || (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(raw.trim()))) {
      throw new BbError('请选择本机文件的完整绝对路径。');
    }
    const full = resolve(raw.trim());
    let st;
    try {
      st = statSync(full);
    } catch {
      throw new BbError(`找不到本机文件：${raw.trim()}`);
    }
    if (!st.isFile()) {
      throw new BbError(`不是有效文件：${raw.trim()}`);
    }
    const name = basename(full);
    if (st.size <= 0) {
      throw new BbError(`文件为空，无法提交：${name}`);
    }
    totalBytes += st.size;
    if (totalBytes > MAX_UPLOAD_BYTES) {
      throw new BbError('附件总大小不能超过 50 MiB。');
    }
    const key = name.toLowerCase();
    if (names.has(key)) {
      throw new BbError(`附件文件名重复，请重命名后再交：${name}`);
    }
    names.add(key);
    files.push({ filename: name, data: readFileSync(full) });
  }
  return files;
}

export function createBbActions({bb}) {
  // A manual link holds only the target, never attachment content or paths.
  const links = new Map();
  let generation = 0;
  function prune() {
    const now = Date.now();
    for (const [id,row] of links) if (!row.busy && now >= row.expires) links.delete(id);
  }
  async function request({courseId,contentId}) {
    const epoch = generation;
    const { title,reviewUrl } = await bb.inspectAssignment({courseId,contentId});
    if (epoch !== generation) throw new BbError('学校账号已切换，请重新查找作业。');
    prune();
    const assignment = {courseId,contentId,title,reviewUrl};
    const id = randomUUID();
    links.set(id,{id,assignment,busy:false,expires:Date.now()+TTL});
    return {id,assignment,state:'awaiting_materials',message:'请打开校园页选择附件并提交。'};
  }
  async function upload({id,files,comment,resubmit,allowLate},signal) {
    prune();
    const row = links.get(id);
    if (!row || row.busy) throw new BbError('作业链接已失效或正在提交。');
    row.busy = true;
    try {
      const result = await bb.submitAssignment({...row.assignment,files,comment,resubmit,allowLate},signal);
      if (result.state !== 'stopped_before_write') links.delete(id);
      return result;
    } finally { row.busy=false; }
  }
  return {
    request,upload,
    async submitDirect({courseId,contentId,filePaths,comment,resubmit,allowLate},signal) {
      return bb.submitAssignment({courseId,contentId,files:readLocalFiles(filePaths),comment,resubmit,allowLate},signal);
    },
    list() { prune(); return Array.from(links.values(),({id,assignment,busy})=>({id,assignment,busy})); },
    clear() { generation++; links.clear(); }
  };
}
