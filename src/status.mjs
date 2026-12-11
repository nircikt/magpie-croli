// src/status.mjs —— 上游拒答的分类与改写
//
// 网关的 403 有三种：设备签名缺失/错误、模型无权限、账号被限制。
// 设备签名问题属于「模型级」错误，绝不能把账号标成登录失效（否则一次 403 杀掉整池）。
// 这里只做分类，不做任何提示词改写。
//
// 0.1.46：删掉死代码 isDeviceError + DEVICE_PATTERNS（全仓零引用，含测试）。
// 设备签名判定实际由 croli.mjs 转发出口的内联正则承担，其词表与本模块不同
// （内联认裸 device/signature，本模块认 missing_signature/bad_signature/device_auth），
// 合并会改变分类行为，故只删死代码、不动既有判定。

const MODEL_UNSERVED = [
  /model[_ -]?not[_ -]?found/i,
  /not[_ -]?served/i,
  /no[_ -]?available[_ -]?channel/i,
  /无可用渠道/,
  /模型不存在/,
]

export function isModelUnserved(text) {
  const value = String(text ?? "").toLowerCase()
  return MODEL_UNSERVED.some((re) => re.test(value))
}
