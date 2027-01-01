// subscription-upload.js 是订阅页保存的上传流程单目标数据源，从
// test-module-src/webroot/subscriptions.js 的 save()（约 380 行起）提取
// begin/chunk 分片上传时序与固定校验错误，供订阅页组件复用：
//   - 原生无依赖的经典脚本 IIFE，可重复加载且保留首个实例；
//   - 仅暴露 Object.freeze({ upload })：upload(rpc, content, encode,
//     onProgress, finish) 异步返回 await finish(token, content.length)
//     的结果；
//   - rpc 必须是函数，本文件只以 rpc('begin')、rpc('chunk',token,
//     String(offset),encode(subarray)) 与 rpc('cancel',token) 调用它：
//     begin 恰好一次，chunk 每片一次、严格串行，cancel 仅在失败清理时
//     至多一次；encode 必须是函数，接收每次的 subarray 并可能抛错；
//     onProgress 必须是函数，每片开始时同步收到整数百分比（与原算法
//     一致：Math.floor(offset*100/content.length)）；finish 必须是函数，
//     全部分片完成后恰好等待一次，返回其结果；
//   - content 只接受非空且不超过 4194304 字节的 Uint8Array：跨 realm
//     判定不依赖 instanceof，以 Object.prototype.toString 的类型标签为
//     准；否则固定以原中文 Error（'内容不能为空或超过 4 MiB。'）拒绝，
//     且不发起任何 rpc；
//   - begin 回执 trim 后必须是 32 位小写十六进制，否则以原中文 Error
//     （'无法开始上传。'）拒绝，同样不发起 cancel；
//   - chunk、onProgress、encode 或 finish 抛错时，只尝试一次
//     await rpc('cancel',token)：即使取消自身失败也保留并重抛原错误，
//     绝不重试任何调用；
//   - 不写 DOM、不缓存任何数据、不做日志、不联网、不执行任何外部命令。
(function (global) {
  'use strict';

  // 重复加载时保留首个实例，不覆盖、不重复注册。
  if (global.StudioSubscriptionUpload) return;

  // 与原实现一致的常量：分片步长与内容上限。
  const CHUNK = 49152;
  const LIMIT = 4194304;

  // 跨 realm 的 Uint8Array 判定：不同上下文的 instanceof 不可靠，类型
  // 标签由对象自身的 @@toStringTag 决定，与所在 realm 无关。
  function isBytes(value) {
    return Object.prototype.toString.call(value) === '[object Uint8Array]';
  }

  async function upload(rpc, content, encode, onProgress, finish) {
    if (!isBytes(content) || !content.length || content.length > LIMIT) {
      throw Error('内容不能为空或超过 4 MiB。');
    }
    const token = (await rpc('begin')).trim();
    if (!/^[0-9a-f]{32}$/.test(token)) throw Error('无法开始上传。');
    try {
      for (let i = 0; i < content.length; i += CHUNK) {
        onProgress(Math.floor(i * 100 / content.length));
        await rpc('chunk', token, String(i), encode(content.subarray(i, i + CHUNK)));
      }
      return await finish(token, content.length);
    } catch (error) {
      // 清理只尝试一次：同步抛错或拒绝都不掩盖、不重试，随后重抛原错误。
      try {
        await rpc('cancel', token);
      } catch (_) {
        // 取消失败也保留原错误。
      }
      throw error;
    }
  }

  global.StudioSubscriptionUpload = Object.freeze({ upload: upload });
})(typeof window !== 'undefined' ? window : globalThis);
