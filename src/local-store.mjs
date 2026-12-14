import { mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const readLabels = { schedule: '课表', saved: '收藏', items: '日程', 'demo-agenda': '示例日程', recommender: '推荐偏好', 'custom-feeds': '自定义订阅' };

export function openLocalStore(dir) {
  const storageIssues = new Map();
  try { mkdirSync(dir, { recursive: true }); }
  catch { storageIssues.set('directory', '本地数据目录不可写'); }
  const read = key => {
    try { return JSON.parse(readFileSync(join(dir, `${key}.json`), 'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT') storageIssues.set(key, `无法读取本地${readLabels[key] ?? '缓存'}，原文件未修改`);
    }
  };
  const write = (key, value) => {
    if (storageIssues.has('directory') || storageIssues.has(key)) throw new Error('本地存储不可用');
    const file = join(dir, `${key}.json`);
    const temp = `${file}.${randomUUID()}.tmp`;
    writeFileSync(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    try { renameSync(temp, file); }
    catch (error) { try { unlinkSync(temp); } catch { /* retain primary error */ } throw error; }
  };
  return { read, write, storageIssues };
}
