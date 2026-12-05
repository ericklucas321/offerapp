package main

import (
	"bytes"
	"encoding/binary"
	"image"
	"image/color"
	"math"
)

var (
	iconOn       = makeICO(color.RGBA{0x1f, 0x9d, 0x55, 0xff})
	iconStarting = makeICO(color.RGBA{0xe0, 0x9b, 0x12, 0xff})
	iconOff      = makeICO(color.RGBA{0x8a, 0x8f, 0x98, 0xff})
)

// drawLogo desenha um disco colorido com um anel branco (a letra "O").
func drawLogo(size int, c color.RGBA) *image.RGBA {
	img := image.NewRGBA(image.Rect(0, 0, size, size))
	center := float64(size) / 2
	outer, ringOut, ringIn := center-0.5, center*0.62, center*0.36
	for y := 0; y < size; y++ {
		for x := 0; x < size; x++ {
			d := math.Hypot(float64(x)+0.5-center, float64(y)+0.5-center)
			cover := clamp(outer - d + 0.5)
			if cover == 0 {
				continue
			}
			px := c
			if ring := clamp(ringOut-d+0.5) * clamp(d-ringIn+0.5); ring > 0 {
				px = mix(c, color.RGBA{0xff, 0xff, 0xff, 0xff}, ring)
			}
			px.A = uint8(float64(px.A) * cover)
			img.SetRGBA(x, y, px)
		}
	}
	return img
}

func clamp(v float64) float64 { return math.Max(0, math.Min(1, v)) }

func mix(a, b color.RGBA, t float64) color.RGBA {
	f := func(x, y uint8) uint8 { return uint8(float64(x)*(1-t) + float64(y)*t) }
	return color.RGBA{f(a.R, b.R), f(a.G, b.G), f(a.B, b.B), 0xff}
}

// makeICO gera um .ico 32x32 em formato BMP de 32 bits, aceito pelo LoadImage do Windows.
func makeICO(c color.RGBA) []byte {
	const size = 32
	img := drawLogo(size, c)
	maskRow := ((size + 31) / 32) * 4
	dibSize := 40 + size*size*4 + maskRow*size
	var b bytes.Buffer
	w := func(v any) { _ = binary.Write(&b, binary.LittleEndian, v) }
	w(uint16(0))
	w(uint16(1))
	w(uint16(1))
	b.Write([]byte{size, size, 0, 0})
	w(uint16(1))
	w(uint16(32))
	w(uint32(dibSize))
	w(uint32(22))
	w(uint32(40))
	w(int32(size))
	w(int32(size * 2))
	w(uint16(1))
	w(uint16(32))
	w(uint32(0))
	w(uint32(size * size * 4))
	w(int32(0))
	w(int32(0))
	w(uint32(0))
	w(uint32(0))
	for y := size - 1; y >= 0; y-- {
		for x := 0; x < size; x++ {
			p := img.RGBAAt(x, y)
			b.Write([]byte{p.B, p.G, p.R, p.A})
		}
	}
	b.Write(make([]byte, maskRow*size))
	return b.Bytes()
}
