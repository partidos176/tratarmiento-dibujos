# 🎬 Tratamiento de Dibujos

Aplicación web para **tratamiento, corte, anotación y montaje de vídeo/dibujos tácticos**. Permite cargar vídeos, extraer capturas, dibujar figuras sobre frames y generar montajes finales.

Stack: **React 19 + Vite 8**, **FFmpeg.wasm**, **mediabunny**, **Firebase** e **IndexedDB**.

> **Nota:** al cargar un vídeo (desde cualquier hoja) se le **quita la pista de audio del archivo**. En MP4 se elimina el `trak` de audio del contenedor (`src/quitarAudioMp4.js`), leyendo solo el `moov` y reconstruyendo el archivo con `Blob.slice()`: funciona con vídeos de varios GB sin cargarlos en memoria y reajusta los offsets si el índice va delante de los datos. Para WebM se usa FFmpeg.wasm (`-map 0:v:0 -an`, con reintento re-codificando). El archivo resultante (sin audio) es el que se guarda, se reproduce y se copia al servidor. Si no se puede quitar el audio, **el vídeo no se carga** y se muestra un aviso. Las notas de voz importadas sí se reproducen con audio (botón ▶).

---

## ✨ Funcionalidades por hoja

### 1. `Base de datos`
- Tabla de archivos/registros (`DATOS` + `VIDEO`).
- Alta de registros y asociación de vídeos.
- Importación de montajes en JSON (incluye notas de voz del export «base datos» de `futbol`, tanto en `notasVoz` como en `payload.audios`, y del export de la hoja «videos» que las guarda en `filas[].audioUrl` con su minuto en `inicio`: texto y audio), con el mismo formato que las acciones: disponibles solo en el desplegable `NOTAS` de `Cortes`. **Cada nota tiene un botón ▶ (■ mientras suena); al pulsarlo se oye su audio de voz y el vídeo salta y se reproduce en el momento de la nota**. También suena al pulsar la fila, el número o el minuto; en estos dos últimos casos, si tiene minuto, el reproductor salta a ese punto (el MIME de los data URL se corrige según la cabecera real: algunos exports etiquetan `audio/webm` audios que son MP4/AAC). El número además marca en azul e inserta la nota en `Montaje` (como otras acciones); Cada nota muestra su **inicio y final** (en vez de solo el minuto) cuando el archivo los trae. El campo de texto de cada nota es editable (se guarda en la sesión y en el JSON); `-`/`+` desplazan inicio y final; ▶/■ reproducen/paran la nota.
- Carga de archivos `.json` guardados con el botón **Guardar** de `Cortes`: se detectan como export de cortes, se restauran y se añade el registro a la tabla.
- Gestión de vídeos ocultos y biblioteca local.
- Botón «Limpiar base de datos» (con confirmación) para borrar registros, vídeos y notas de la hoja. También elimina de IndexedDB los blobs de los vídeos (store `videos`) y de las animaciones/capturas (store `capturas`), vacía las capturas y el montaje asociado, y borra la sesión guardada para que nada resucite al recargar.
- Persistencia de vídeos en IndexedDB.

### 2. `Cortes`
- Carga de vídeo para cortar.
- Marcado de cortes sobre el vídeo.
- Cada corte de la lista tiene una **×** junto a los botones − / + que lo borra (previo aviso), eliminando también su duración, nombre, acción, foto y edición guardadas.
- El campo *Nombre* de cada corte sugiere automáticamente el texto ya escrito en los cortes anteriores (nombres y acciones), como autocompletado predictivo al escribir.
- Recorte de clips con FFmpeg.wasm.
- Botón **Guardar**: exporta todos los cortes (marcas, duraciones, nombres, acciones, fotos y edición) **y las notas de voz con su audio** a un archivo `.json` que luego se puede cargar en `Base de datos`. Las notas también se conservan en la sesión local.

### 3. `Edición`
- Captura de frames del vídeo.
- Dibujo de figuras: triángulos redondeados, cuadrados, elipses, líneas, flechas, cilindros y trazos.
- En el círculo/ellipse y en el cuadrado se puede ajustar el grosor del borde y ponerlo en discontinuo (igual que flechas). El borde se exporta con el mismo grosor y opacidad que se ve en el editor (antes el vídeo generado lo difuminaba hasta hacerlo invisible).
- El círculo/ellipse se puede girar: al insertarlo/seleccionarlo aparece un tirador rosa «Girar círculo» sobre la figura que se arrastra para rotarla, además del deslizador *Rotar* en el panel de propiedades (la rotación se conserva en la exportación y en el vídeo).
- Selección, movimiento y borrado de figuras.
- Menú contextual (botón derecho) sobre una figura con opciones: copiar, borrar, agrandar y cambiar color.
- Pantalla completa del editor.
- Exportación de captura anotada y salto a `Montaje`.
- Animaciones/preview de capturas.

### 4. `Montaje`
- Composición de filas/tramos de vídeo e imágenes.
- `Limpiar` (con confirmación): borra todos los datos locales (base de datos, vídeos, cortes, montaje, capturas, notas y sesión) y recarga la app.
- Fundidos y transiciones.
- Reproducción de preview.
- El botón *Imagen* de la hoja Montaje acepta también archivos de vídeo
  (además de imágenes), insertándolos como clips sueltos.
- Exportación de vídeo final (vía rápida con FFmpeg en el servidor local, con
  informe de fases en formato `MM:SS`; si el servidor descarta algún fundido
  lo indica el informe).
- Indicador **Real** junto al botón *Limpiar*: duración estimada del vídeo
  final para las líneas seleccionadas (periodos + animaciones + imágenes
  + duración exacta de los vídeos insertados como clips, −d/2 por cada
  fundido y recorte al final del vídeo base); coincide con lo que informa
  la descarga.
- Guardado/carga de sesión.
- Botón `Exportar` (JSON, formato v3): las imágenes/base64 repetidos se guardan **una sola vez** en `__datos` y el resto del archivo usa tokens (al importar se reconstruyen). Un partido que antes generaba ~135 MB ahora genera ~53 MB, evitando que la página se quede en blanco por falta de memoria al descargar. Los exports antiguos (sin `__datos`) siguen importándose igual. En Chrome/Edge se escribe directamente en el archivo elegido (File System Access API); en otros navegadores se usa la descarga clásica.
- Los vídeos de hasta 20 MB se incrustan como `videoDataUrl` para que el archivo sea portable; los vídeos más grandes **no se incrustan**: se guardan en IndexedDB y el JSON guarda solo `videoBlobKey` con nombre/tamaño. Al importar ese JSON en el **mismo navegador** el vídeo se recupera automáticamente; en otro navegador avisa y hay que volver a cargarlo. Los clips/animaciones pequeños siguen viajando dentro del JSON.

---

## 🧩 Módulos internos

| Archivo | Función |
|---|---|
| `src/TratamientoApp.jsx` | Aplicación principal: estado, hojas, editor, cortes y montaje. |
| `src/persistencia.js` | IndexedDB (`tratamiento-dibujos`): stores `videos`, `imagenes`, `capturas`, `sesion`; guardar/cargar/limpiar sesión y vídeos. |
| `src/estimacionMontaje.js` | `estimarDuracionMontaje(filas, opts)`: duración real estimada del montaje (periodos + animaciones + imágenes − d/2 por fundido) sin tocar el servidor. Espejo de la aritmética de `construirPlanMontaje`. |
| `src/ffmpegUtil.js` | Carga FFmpeg.wasm, `quitarAudioVideo`, `trimVideo`, `framesToVideo`, `isFFmpegSupported`. |
| `src/quitarAudioMp4.js` | Quita el `trak` de audio de un MP4 por rangos, sin cargar el archivo en memoria (vídeos de varios GB). |
| `src/mp4Demux.js` | Lector MP4 mínimo sin dependencias: enumera muestras de vídeo para `VideoDecoder`. |
| `src/firebase.js` | Configuración Firebase (RTDB + Auth). **Requiere rellenar las credenciales.** |
| `src/App.jsx` | Monta `TratamientoApp`. |

---

## 📁 Estructura

```
tratarmiento-dibujos/
├── src/
│   ├── TratamientoApp.jsx
│   ├── App.jsx
│   ├── main.jsx
│   ├── persistencia.js
│   ├── ffmpegUtil.js
│   ├── mp4Demux.js
│   ├── firebase.js
│   └── index.css
├── AGENTS.md
├── vite.config.js
└── package.json
```

---

## 🚀 Instalación y Puesta en Marcha

### Prerrequisitos
- Node.js **26.0.0 o superior**
- pnpm

### Instalación
```bash
pnpm install
```

> El proyecto usa **pnpm** (`pnpm-lock.yaml`). No uses `npm install` ni generes `package-lock.json`.

### Desarrollo
```bash
pnpm dev
```

Abrir `http://localhost:5173`.

### Build
```bash
pnpm build
```

### Deploy (Firebase Hosting)
```bash
pnpm deploy
```

> Antes de usar Firebase, rellena `src/firebase.js` con la configuración del proyecto.

### Auto-actualización local (lunes / arranque)

El proyecto incluye un script que ejecuta `git pull`, `pnpm install` y `pnpm run build`,
y envía una notificación de Windows con el resultado:

- Script: `scripts/auto-update.ps1` (también `scripts/auto-update.bat`).
- Log: `%LOCALAPPDATA%\\tratarmiento-dibujos\\auto-update.log`.

Para automatizarlo (lunes a las 09:00 y al iniciar sesión):

```powershell
powershell -ExecutionPolicy Bypass -File scripts\\register-task.ps1
```

Para desactivarlo:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\\unregister-task.ps1
```

Ejecución manual:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\\auto-update.ps1
```

---

## 📦 Stack principal

- **React 19** + **Vite 8**
- **Firebase** Realtime Database + Auth
- **FFmpeg.wasm** (`@ffmpeg/ffmpeg`, `@ffmpeg/util`)
- **mediabunny**
- **IndexedDB** para persistencia local
- **firebase-tools** para deploy

---

## 🔐 Seguridad y mantenimiento

- `engines.node` y `.nvmrc` los actualiza el workflow `update-node.yml` a la última LTS de Node.js (03:00 UTC diario).
- **Dependabot** diario: npm a las 04:30 y GitHub Actions a las 05:30 (hora de Madrid), agrupado en `todas` y con `target-branch: main`. Las actualizaciones *major* se gestionan manualmente.
- **CI** (`ci.yml`): instala con pnpm y comprueba el build; el auto-merge de Dependabot espera a que CI pase antes de fusionar.
- **Regla de código**: ningún componente nuevo debe superar las 500 líneas (ver `AGENTS.md`).
- Mantener este README actualizado con cualquier cambio relevante.

### Cambios importantes

- **2026-12-13**: nuevo botón **CERRAR** junto a la duración estimada en `Montaje`: pide confirmación, borra del servidor el vídeo cacheado y las animaciones (`.webm`/`.mp4`, conserva las imágenes) y cierra la aplicación.
- **2026-12-13**: corregido el `OUT_OF_MEMORY` que cerraba la pestaña al abrir la app: FFmpeg (WASM) se cargaba al arrancar aunque no se fuera a usar. Ahora se carga solo cuando se procesa un vídeo (quitar audio, recortar o generar animaciones); en MP4 se prueba primero el remux directo, que no necesita FFmpeg. También corregida la pérdida de la sesión de `Montaje` al recargar: el guardado automático escribía el estado vacío inicial encima de la sesión guardada si la carga (IndexedDB) tardaba más de 1 s.
- **2026-12-11**: botón **×** junto a − / + en cada corte de `Cortes` para borrarlo (con confirmación) y eliminar también sus datos asociados.
- **2026-12-11**: al pulsar ▶ en una nota de voz de `Cortes`, además de oírse la nota, el vídeo salta y se reproduce en el momento de la nota (usa `inicio` si no tiene `minuto`).
- **2026-12-07**: corregida la inserción de imágenes en `Montaje`: el botón **Imagen / Video** intentaba leer el fichero con una variable fuera de ámbito (`file` solo existe en la rama de vídeo), así que saltaba un error y la imagen no se añadía a la lista. Ahora se lee el fichero realmente seleccionado.
- **2026-12-03**: corregido el grosor del borde de círculos/elipses (y cuadrados) en los vídeos generados: el trazo ya no hereda la opacidad del relleno, así que se ve igual al reproducir el corte que en `Edición`. Las animaciones ya guardadas se pueden actualizar con **Regenerar vídeos** en `Montaje`.
- **2026-12-01**: autocompletado predictivo en el campo *Nombre* de `Cortes`: al escribir se sugieren los nombres/acciones ya usados en los cortes anteriores.
- **2026-11-20**: botón **Guardar** en `Cortes` que exporta todos los cortes a `.json`; el import `.json` de `Base de datos` detecta ese formato, lo lee y registra el archivo en la tabla.
- **2026-11-18**: calcada la configuración de `Noticias`: Dependabot diario y escalonado (también para GitHub Actions), CI con pnpm, auto-merge tras CI y `update-node.yml` + `scripts/update-node-version.mjs` para actualizar Node.js a la última LTS con commit directo a `main`.
