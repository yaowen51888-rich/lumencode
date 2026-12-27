// Test-only setup，经 npm test 的 --import 注入。
// 给 fs.rmSync 加默认重试，规避 better-sqlite3 在 Windows 上 close 后
// 文件句柄异步释放导致的 rmSync ENOTEMPTY/EPERM/EBUSY 偶发失败（不影响生产，生产不经此文件加载）。
import fs from 'node:fs';

const _rmSync = fs.rmSync;
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
fs.rmSync = function rmSyncRetry(path, options = {}) {
  const maxRetries = options.maxRetries ?? 20;
  const retryDelay = options.retryDelay ?? 100;
  const retryOptions = {
    recursive: true,
    force: true,
    ...options,
    maxRetries,
    retryDelay,
  };
  for (let attempt = 0; ; attempt++) {
    try {
      return _rmSync(path, retryOptions);
    } catch (error) {
      // Node 内建 maxRetries 不覆盖所有 Windows EBUSY；显式等待句柄释放。
      if (error.code !== 'EBUSY' || attempt >= maxRetries) throw error;
      Atomics.wait(sleepBuffer, 0, 0, retryDelay);
    }
  }
};
