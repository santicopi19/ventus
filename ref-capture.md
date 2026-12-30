# Captura y grabación (v0.088)

Código: `public/libs/earth/1.0.0/earth.js`. `[SCRSHT]` y `[REC]` usan el mismo compositor, así que lo que
se descarga coincide con lo que se ve. Todo ocurre en el navegador: nada se envía al servidor.

## Compositor: `buildCompositor(w, h)`

- `refresh()` (asíncrono): convierte los SVG `#map` y `#foreground` en imágenes con `svgToImage()`, que copia los
  estilos de la hoja CSS y escala con `viewBox`.
- `draw()`: apila `#map`, `#animation`, `#overlay` y `#foreground` (el mismo orden que la página, sin las capas
  ocultas), escalados al tamaño de salida, y aplica gris, brillo y contraste.
- El ajuste usa `ctx.filter`. Si el navegador no lo tiene (Safari), se hace píxel por píxel con el mismo resultado.

## `[SCRSHT]`: `captureScreenshot()`

Compone un cuadro a la resolución real de la pantalla (`devicePixelRatio`), descarga el PNG y muestra el destello verde.

## `[REC]`: `toggleRecording()`

1. Oculta el panel y arma el compositor a la escala elegida (`1x`, `2x`, `RETINA`).
2. `renderFrame()` dibuja cada cuadro y **se vuelve a pedir a sí mismo** con `requestAnimationFrame`. Sin eso, el
   video queda congelado (falla de v0.075 a v0.080).
3. `captureStream(fps)` + `MediaRecorder` generan MP4, o WebM si no hay MP4.
4. Si se mueve el globo mientras graba, `refresh()` actualiza las costas.
5. Al terminar el tiempo o tocar `[REC*]`, descarga el video y restaura el panel.

Calidad: LOW 0,5 / MID 2,5 / HIGH 10 / ULTRA 50 Mbps. FPS: 24, 30, 60, 120 (limitado por la pantalla).
Duración: `MM:SS` o segundos, hasta 60 minutos.

`npm test` comprueba que el video avance y ocupe todo el cuadro.
