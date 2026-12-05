//go:build iconpng

package main

import (
	"image/color"
	"image/png"
	"os"
)

// Gera o ícone do executável em qualquer sistema: go run -tags iconpng . caminho.png
func main() {
	f, err := os.Create(os.Args[1])
	if err != nil {
		panic(err)
	}
	defer f.Close()
	if err := png.Encode(f, drawLogo(256, color.RGBA{0x1f, 0x9d, 0x55, 0xff})); err != nil {
		panic(err)
	}
}
