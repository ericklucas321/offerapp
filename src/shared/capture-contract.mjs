export const CAPTURE_PROTOCOL = Object.freeze({
  maxBodyBytes: 131072,
});
export function captureStock(capture) {
  if (!capture || capture.stage !== 'product') return 'unknown';
  const available = capture.available === true || capture.available === 1;
  if (available && (!capture.stock_status || capture.stock_status === 'available'))
    return 'available';
  if (!available && capture.stock_status === 'unavailable') return 'unavailable';
  return 'unknown';
}
