import { FFmpeg } from '@ffmpeg/ffmpeg';
import { toBlobURL, fetchFile } from '@ffmpeg/util';
import { quitarAudioMp4 } from './quitarAudioMp4';

let ffmpegRef = null;
let loadingRef = null;
let contadorSinAudio = 0;

// Quita la pista de audio del archivo: solo se conserva el stream de vídeo.
// Primero prueba un remux (-c copy, sin pérdida y muy rápido). Si el códec
// del original no se puede copiar al contenedor de salida, reintenta
// re-codificando solo el vídeo. Nunca devuelve un archivo con audio.
export const quitarAudioVideo = async (videoBlob, ext = 'mp4') => {
  const ffmpeg = await loadFFmpeg();
  const extension = ext === 'mp4' ? 'mp4' : 'webm';
  const mime = extension === 'mp4' ? 'video/mp4' : 'video/webm';
  // En MP4 se quita el trak de audio directamente del contenedor: no carga
  // el archivo en memoria, así que funciona con vídeos de varios GB.
  if (extension === 'mp4') {
    try {
      return await quitarAudioMp4(videoBlob);
    } catch (e) {
      console.warn('No se pudo quitar el audio del contenedor MP4, se prueba FFmpeg', e);
    }
  }
  const id = ++contadorSinAudio;
  const inputName = `sa_in_${id}.${extension}`;
  const outRemux = `sa_rm_${id}.${extension}`;
  const outReenc = `sa_re_${id}.${extension}`;
  await ffmpeg.writeFile(inputName, new Uint8Array(await fetchFile(videoBlob)));
  const leer = async (nombre) => {
    const data = await ffmpeg.readFile(nombre);
    if (!data || !data.length) throw new Error('salida vacía');
    return new Blob([new Uint8Array(data)], { type: mime });
  };
  try {
    let code = await ffmpeg.exec(['-i', inputName, '-map', '0:v:0', '-c', 'copy', '-an', outRemux]);
    if (code === 0) {
      try { return await leer(outRemux); } catch (_) { /* se prueba el reintento */ }
    }
    const args = extension === 'mp4'
      ? ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', '-pix_fmt', 'yuv420p', '-movflags', '+faststart']
      : ['-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '4M', '-pix_fmt', 'yuv420p'];
    code = await ffmpeg.exec(['-i', inputName, '-map', '0:v:0', ...args, '-an', outReenc]);
    if (code !== 0) throw new Error('FFmpeg devolvió el código ' + code);
    return await leer(outReenc);
  } finally {
    for (const nombre of [inputName, outRemux, outReenc]) {
      try { await ffmpeg.deleteFile(nombre); } catch (_) {}
    }
  }
};

export const loadFFmpeg = async () => {
  if (ffmpegRef) return ffmpegRef;
  if (loadingRef) return loadingRef;

  loadingRef = (async () => {
    const ffmpeg = new FFmpeg();
    const baseURL = 'https://unpkg.com/@ffmpeg/core@0.12.6/dist/esm';
    await ffmpeg.load({
      coreURL: await toBlobURL(`${baseURL}/ffmpeg-core.js`, 'text/javascript'),
      wasmURL: await toBlobURL(`${baseURL}/ffmpeg-core.wasm`, 'application/wasm'),
    });
    ffmpegRef = ffmpeg;
    return ffmpeg;
  })();

  try {
    return await loadingRef;
  } catch (e) {
    loadingRef = null;
    throw e;
  }
};

export const trimVideo = async (videoBlob, startTime, endTime, ext = 'mp4') => {
  const ffmpeg = await loadFFmpeg();
  const inputName = `input.${ext === 'mp4' ? 'mp4' : 'webm'}`;
  const outputName = `output.${ext}`;
  await ffmpeg.writeFile(inputName, new Uint8Array(await fetchFile(videoBlob)));
  const duration = endTime - startTime;
  await ffmpeg.exec([
    '-ss', String(startTime),
    '-i', inputName,
    '-t', String(duration),
    '-c', 'copy',
    '-an',
    '-avoid_negative_ts', 'make_zero',
    outputName
  ]);
  const data = await ffmpeg.readFile(outputName);
  await ffmpeg.deleteFile(inputName);
  await ffmpeg.deleteFile(outputName);
  return new Blob([data.buffer], { type: ext === 'mp4' ? 'video/mp4' : 'video/webm' });
};

export const framesToVideo = async (frames, fps = 30, ext = 'mp4') => {
  const ffmpeg = await loadFFmpeg();
  const inputPattern = 'frame_%05d.png';
  const outputName = `output.${ext}`;

  for (let i = 0; i < frames.length; i++) {
    const padded = String(i + 1).padStart(5, '0');
    const fileName = `frame_${padded}.png`;
    await ffmpeg.writeFile(fileName, new Uint8Array(await fetchFile(frames[i])));
  }

  await ffmpeg.exec([
    '-framerate', String(fps),
    '-i', inputPattern,
    '-c:v', ext === 'mp4' ? 'libx264' : 'libvpx-vp9',
    '-pix_fmt', 'yuv420p',
    '-b:v', '8M',
    '-an',
    outputName
  ]);

  const data = await ffmpeg.readFile(outputName);
  for (let i = 0; i < frames.length; i++) {
    const padded = String(i + 1).padStart(5, '0');
    try { await ffmpeg.deleteFile(`frame_${padded}.png`); } catch (_) {}
  }
  try { await ffmpeg.deleteFile(outputName); } catch (_) {}

  return new Blob([data.buffer], { type: ext === 'mp4' ? 'video/mp4' : 'video/webm' });
};

export const isFFmpegSupported = () => {
  try {
    return typeof WebAssembly !== 'undefined';
  } catch (_) {
    return false;
  }
};
