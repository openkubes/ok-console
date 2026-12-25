import qrcode from 'qrcode-generator'

// Quiet zone of four modules on every side, as the QR specification requires for reliable scanning.
export const QR_QUIET_ZONE = 4

// Encodes text as a QR matrix in the browser. Nothing leaves the page: no network request, no storage, no logging.
// The text is encoded as UTF-8 bytes; otpauth URIs are ASCII, so this only matters for unusual labels.
export function qrMatrix(text: string): boolean[][] {
  const code = qrcode(0, 'M')
  code.addData(String.fromCharCode(...new TextEncoder().encode(text)), 'Byte')
  code.make()
  const size = code.getModuleCount()
  return Array.from({ length: size }, (_, row) => Array.from({ length: size }, (_, col) => code.isDark(row, col)))
}
