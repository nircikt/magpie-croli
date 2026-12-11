// src/status.mjs —— 上游拒答的分类与改写
//
// 网关的 403 有三种：设备签名缺失/错误、模型无权限、账号被限制。
// 设备签名问题属于「模型级」错误，绝不能把账号标成登录失效（否则一次 403 杀掉整池）。
// 这里只做分类，不做任何提示词改写。

const DEVICE_PATTERNS = [
  /x-croli-device/i,
  /missing_signature/i,
  /bad_signature/i,
  /device[_ -]?auth/i,
  /access_denied/i,
]

const MODEL_UNSERVED = [
  /model[_ -]?not[_ -]?found/i,
  /not[_ -]?served/i,
  /no[_ -]?available[_ -]?channel/i,
  /无可用渠道/,
  /模型不存在/,
]

export function isDeviceError(text) {
  const value = String(text ?? "")
  return DEVICE_PATTERNS.some((re) => re.test(value))
}

export function isModelUnserved(text) {
  const value = String(text ?? "").toLowerCase()
  return MODEL_UNSERVED.some((re) => re.test(value))
}
