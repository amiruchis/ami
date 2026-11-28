# Contador por Foto

App web que cuenta objetos en una foto (monedas, pastillas, tornillos, semillas…).
Funciona en el móvil y en el ordenador, sin instalar nada, y **la foto nunca sale
del dispositivo**: todo el análisis se hace en el navegador.

## Uso

1. Abre `index.html` en el navegador (doble clic basta; también sirve cualquier
   servidor estático, p. ej. `python3 -m http.server` dentro de esta carpeta, o GitHub Pages).
2. Pulsa **Tomar foto** (en el móvil abre la cámara) o **Elegir imagen**. También
   puedes arrastrar o pegar una imagen.
3. Lee el recuento. Si algo está mal:
   - **Toca un marcador** para quitarlo; vuelve a tocarlo para recuperarlo.
   - **Toca donde falte un objeto** para añadirlo.
   - **Deshacer** (o Ctrl+Z) revierte la última corrección.
4. Si el resultado está muy desviado, cambia los ajustes:
   - **Qué contar**: *Automático* detecta lo que se distingue del fondo. Si los
     objetos cubren casi toda la foto, elige *Oscuros* o *Claros*.
   - **Sensibilidad**: más alta si faltan objetos poco contrastados; más baja si cuenta sombras o manchas.
   - **Separar objetos pegados**: más alta si cuenta dos objetos que se tocan como uno.
   - **Ignorar objetos pequeños**: descarta polvo y migas.
   - **Resolución Alta**: para muchos objetos muy pequeños.

Las correcciones se conservan aunque cambies los ajustes.

### Para que cuente bien
- Fondo liso que contraste con los objetos, foto desde arriba y luz uniforme.
- Objetos sin amontonar: si uno tapa a otro, no se puede contar.

## Cómo funciona (`counter.js`)

1. Modela el fondo con una superficie cuadrática robusta (corrige viñeteo y luz
   lateral) y lo refina localmente para corregir sombras.
2. Calcula el contraste de cada píxel con el fondo y lo umbraliza con el menor entre
   Otsu y un umbral de ruido (mediana + 6·MAD), para no perder objetos poco contrastados.
3. Rellena los huecos de borde suave (reflejos en monedas) pero no los huecos entre
   objetos, que tienen bordes nítidos.
4. Separa objetos que se tocan con la transformada de distancia y una agrupación por
   persistencia: dos picos son objetos distintos si el "cuello" entre ellos es estrecho.
5. Descarta lo que sea mucho más pequeño que el tamaño típico.

Sin dependencias. El análisis corre en un Web Worker (`worker.js`); si el navegador no
lo permite (p. ej. con `file://`), corre en el hilo principal.

## Tests

```sh
node --test contador-objetos/tests/*.test.js
```

Cubren objetos oscuros y claros, objetos que se tocan (parejas, hexágonos y rejillas
densas), objetos alargados, color sin diferencia de brillo, iluminación muy desigual,
anillos, reflejos, tamaños mezclados, imagen vacía, objetos cortados por el borde y rendimiento.

## Limitaciones

- Objetos apilados o que se tapan entre sí no pueden contarse de forma fiable.
- Objetos del mismo color que el fondo no se detectan.
- No reconoce *tipos* de objeto: cuenta todo lo que destaca del fondo. Para contar
  sólo una clase, usa un fondo donde sólo esa clase contraste, o corrige a mano.
