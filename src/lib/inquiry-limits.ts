/** Shared field bounds and pure buyer email predicate; canonical sanitization remains server-owned. */
export const inquiryLimits = { fullName: 100, email: 254, message: 2000 } as const;

// 在 zod 默认邮箱正则基础上只放宽浏览器 type="email" 接受的两类：
// local part 允许 & 和 #，顶级域允许 xn-- punycode；域名仍至少要有一个点。
export const BUYER_EMAIL_PATTERN =
  // 回溯安全：结构与 zod 默认邮箱正则相同：每个域名标签以 . 结尾、无歧义回溯，且输入受请求体大小限制。
  /^(?!\.)(?!.*\.\.)([A-Za-z0-9_'+\-.&#]*)[A-Za-z0-9_+\-&#]@([A-Za-z0-9][A-Za-z0-9-]*\.)+([A-Za-z]{2,}|[xX][nN]--[A-Za-z0-9-]*[A-Za-z0-9])$/;

export const hasSpreadsheetFormulaPrefix = (value: string) => /^[=+\-@]/.test(value);

export function isValidBuyerEmail(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= inquiryLimits.email &&
    BUYER_EMAIL_PATTERN.test(value) &&
    !hasSpreadsheetFormulaPrefix(value)
  );
}
