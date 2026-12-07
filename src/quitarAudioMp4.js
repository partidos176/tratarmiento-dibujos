// Quita la pista de audio de un MP4 sin cargar el archivo en memoria.
//
// Un MP4 es una sucesión de cajas: `mdat` guarda los bytes de vídeo/audio y
// `moov` describe qué muestras pertenecen a cada pista (`trak`). Si se quita
// el `trak` cuyo handler es `soun` y se deja `mdat` intacto, los offsets de
// las muestras de vídeo siguen siendo válidos y el archivo resultante no
// tiene pista de audio. Solo se leen las cabeceras y el `moov`; el resto se
// reconstruye con Blob.slice(), que no copia los 2 GB del vídeo.

const u32 = (d, o) => ((d[o] * 0x1000000) + (d[o + 1] << 16) + (d[o + 2] << 8) + d[o + 3]);
const u64 = (d, o) => u32(d, o) * 4294967296 + u32(d, o + 4);
const cc = (d, o) => String.fromCharCode(d[o], d[o + 1], d[o + 2], d[o + 3]);

const recorrerCajas = (d, inicio, fin) => {
  const out = [];
  let o = inicio;
  while (o + 8 <= fin) {
    let size = u32(d, o);
    const type = cc(d, o + 4);
    let hdr = 8;
    if (size === 1) {
      if (o + 16 > fin) break;
      size = u64(d, o + 8);
      hdr = 16;
    } else if (size === 0) {
      size = fin - o;
    }
    if (size < hdr || o + size > fin) break;
    out.push({ type, inicio: o, fin: o + size, datos: o + hdr, hdr });
    o += size;
  }
  return out;
};

const primeraCaja = (d, inicio, fin, type) => recorrerCajas(d, inicio, fin).find(b => b.type === type) || null;

const esTrackDeAudio = (d, trak) => {
  const mdia = primeraCaja(d, trak.datos, trak.fin, 'mdia');
  if (!mdia) return false;
  const hdlr = primeraCaja(d, mdia.datos, mdia.fin, 'hdlr');
  return !!hdlr && cc(d, hdlr.datos + 8) === 'soun';
};

// Si el moov va delante del mdat, al quitar un trak el mdat se desplaza hacia
// atrás: hay que restar ese desplazamiento a los offsets de las muestras de
// vídeo (stco/co64) o el reproductor leería bytes del sitio equivocado.
const ajustarOffsets = (d, delta) => {
  const vista = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const raiz = recorrerCajas(d, 0, d.length).find(b => b.type === 'moov');
  if (!raiz) return;
  for (const trak of recorrerCajas(d, raiz.datos, raiz.fin).filter(b => b.type === 'trak')) {
    const mdia = primeraCaja(d, trak.datos, trak.fin, 'mdia');
    if (!mdia) continue;
    const minf = primeraCaja(d, mdia.datos, mdia.fin, 'minf');
    if (!minf) continue;
    const stbl = primeraCaja(d, minf.datos, minf.fin, 'stbl');
    if (!stbl) continue;
    for (const tipo of ['stco', 'co64']) {
      const caja = primeraCaja(d, stbl.datos, stbl.fin, tipo);
      if (!caja) continue;
      const n = u32(d, caja.datos + 4);
      const base = caja.datos + 8;
      for (let i = 0; i < n; i++) {
        if (tipo === 'stco') {
          const p = base + i * 4;
          vista.setUint32(p, u32(d, p) - delta);
        } else {
          const p = base + i * 8;
          const valor = u32(d, p) * 4294967296 + u32(d, p + 4) - delta;
          vista.setUint32(p, Math.floor(valor / 4294967296));
          vista.setUint32(p + 4, valor >>> 0);
        }
      }
    }
  }
};

/**
 * @param {Blob} blob vídeo MP4
 * @returns {Promise<Blob>} el mismo MP4 sin pista de audio
 */
export const quitarAudioMp4 = async (blob) => {
  const leer = async (a, b) => new Uint8Array(await blob.slice(a, b).arrayBuffer());

  const tops = [];
  let off = 0;
  while (off + 8 <= blob.size) {
    const cab = await leer(off, Math.min(off + 16, blob.size));
    let size = u32(cab, 0);
    const type = cc(cab, 4);
    let hdr = 8;
    if (size === 1) {
      if (cab.length < 16) break;
      size = u64(cab, 8);
      hdr = 16;
    } else if (size === 0) {
      size = blob.size - off;
    }
    if (size < hdr || off + size > blob.size) break;
    tops.push({ type, inicio: off, fin: off + size });
    off += size;
  }

  const moov = tops.find(b => b.type === 'moov');
  if (!moov) throw new Error('MP4 sin caja moov');

  const d = await leer(moov.inicio, moov.fin);
  const moovBox = recorrerCajas(d, 0, d.length).find(b => b.type === 'moov');
  if (!moovBox) throw new Error('caja moov inválida');

  const hijos = recorrerCajas(d, moovBox.datos, moovBox.fin);
  const audio = hijos.filter(b => b.type === 'trak' && esTrackDeAudio(d, b));
  if (!audio.length) return blob; // ya venía sin audio

  const quitar = new Set(audio.map(b => b.inicio));
  const conservados = hijos.filter(b => !quitar.has(b.inicio));
  const cabecera = moovBox.hdr;
  const longitud = cabecera + conservados.reduce((s, b) => s + (b.fin - b.inicio), 0);
  const nuevoMoov = new Uint8Array(longitud);
  const vista = new DataView(nuevoMoov.buffer);

  if (cabecera === 8) {
    vista.setUint32(0, longitud);
    nuevoMoov.set(d.subarray(4, 8), 4);
  } else {
    vista.setUint32(0, 1);
    nuevoMoov.set(d.subarray(4, 8), 4);
    vista.setUint32(8, Math.floor(longitud / 4294967296));
    vista.setUint32(12, longitud >>> 0);
  }

  let p = cabecera;
  for (const b of conservados) {
    nuevoMoov.set(d.subarray(b.inicio, b.fin), p);
    p += b.fin - b.inicio;
  }

  const mdat = tops.find(b => b.type === 'mdat');
  const delta = (moov.fin - moov.inicio) - nuevoMoov.length;
  if (mdat && moov.inicio < mdat.inicio && delta > 0) ajustarOffsets(nuevoMoov, delta);

  return new Blob([
    blob.slice(0, moov.inicio),
    nuevoMoov,
    blob.slice(moov.fin)
  ], { type: 'video/mp4' });
};
