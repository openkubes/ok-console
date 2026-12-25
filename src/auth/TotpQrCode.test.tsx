import { render, screen } from '@testing-library/react'
import jsQR from 'jsqr'
import { describe, expect, it } from 'vitest'
import { QR_QUIET_ZONE, qrMatrix } from './qrMatrix'
import { TotpQrCode } from './TotpQrCode'

const URI = 'otpauth://totp/OpenKubes%20Console%3Areader?secret=JBSWY3DPEHPK3PXP&issuer=OpenKubes%20Console&algorithm=SHA1&digits=6&period=30'

// Rasterises the rendered SVG path (one "M x y h1v1h-1z" square per dark module) and decodes it with an independent
// QR reader, so the test proves the image scans to the exact URI rather than only that some SVG was drawn.
function decodeSvg(svg: SVGSVGElement) {
  const extent = Number(svg.getAttribute('viewBox')!.split(' ')[2])
  const scale = 4
  const width = extent * scale
  const pixels = new Uint8ClampedArray(width * width * 4).fill(255)
  for (const [, x, y] of svg.querySelector('path')!.getAttribute('d')!.matchAll(/M(\d+) (\d+)/g)) {
    for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
      const offset = (((Number(y) * scale + dy) * width) + Number(x) * scale + dx) * 4
      pixels[offset] = pixels[offset + 1] = pixels[offset + 2] = 0
    }
  }
  return jsQR(pixels, width, width)?.data
}

describe('TotpQrCode', () => {
  it('renders a labelled inline SVG that decodes to the otpauth URI', () => {
    render(<TotpQrCode uri={URI} label="QR code to add reader to an authenticator app"/>)
    const svg = screen.getByRole('img', { name: 'QR code to add reader to an authenticator app' }) as unknown as SVGSVGElement
    expect(svg.tagName.toLowerCase()).toBe('svg')
    expect(svg.querySelector('image, foreignObject')).toBeNull()
    expect(decodeSvg(svg)).toBe(URI)
  })

  it('keeps a quiet zone of four light modules around the symbol', () => {
    const matrix = qrMatrix(URI)
    const { container } = render(<TotpQrCode uri={URI}/>)
    const svg = container.querySelector('svg')!
    expect(svg.getAttribute('viewBox')).toBe(`0 0 ${matrix.length + 2 * QR_QUIET_ZONE} ${matrix.length + 2 * QR_QUIET_ZONE}`)
    const coordinates = [...svg.querySelector('path')!.getAttribute('d')!.matchAll(/M(\d+) (\d+)/g)].flatMap(([, x, y]) => [Number(x), Number(y)])
    expect(Math.min(...coordinates)).toBe(QR_QUIET_ZONE)
    expect(Math.max(...coordinates)).toBe(matrix.length + QR_QUIET_ZONE - 1)
    // Finder pattern corner: the top-left module of the symbol is dark.
    expect(matrix[0][0]).toBe(true)
  })

  it('encodes non-ASCII labels as UTF-8', () => {
    const uri = 'otpauth://totp/Jörg?secret=JBSWY3DPEHPK3PXP'
    const { container } = render(<TotpQrCode uri={uri}/>)
    expect(decodeSvg(container.querySelector('svg')!)).toBe(uri)
  })
})
