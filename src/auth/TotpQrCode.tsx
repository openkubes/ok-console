import { useMemo } from 'react'
import { QR_QUIET_ZONE, qrMatrix } from './qrMatrix'

// An authenticator enrolment QR code drawn as inline SVG with an accessible label. The setup key and URI stay
// available as text next to it for people who cannot scan.
export function TotpQrCode({ uri, label = 'QR code for your authenticator app', size = 200 }: { uri: string, label?: string, size?: number }) {
  const { path, extent } = useMemo(() => {
    const matrix = qrMatrix(uri)
    const commands: string[] = []
    matrix.forEach((cells, row) => cells.forEach((dark, col) => {
      if (dark) commands.push(`M${col + QR_QUIET_ZONE} ${row + QR_QUIET_ZONE}h1v1h-1z`)
    }))
    return { path: commands.join(''), extent: matrix.length + QR_QUIET_ZONE * 2 }
  }, [uri])
  return <svg className="totp-qr" role="img" aria-label={label} width={size} height={size} viewBox={`0 0 ${extent} ${extent}`}
    shapeRendering="crispEdges" xmlns="http://www.w3.org/2000/svg">
    <rect width={extent} height={extent} fill="#ffffff"/>
    <path d={path} fill="#000000"/>
  </svg>
}
