import { useState, useRef, useEffect } from 'react';
import { guardarSesion, cargarSesion, guardarVideosBD, cargarVideosBD, borrarTodoLocal, limpiarBaseDeDatos, guardarBlobVideoExport, leerBlobVideoExport } from './persistencia';
import { loadFFmpeg, isFFmpegSupported, quitarAudioVideo } from './ffmpegUtil';
// fetchFile sale solo de aqui. Antes ademas se hacia un await import('@ffmpeg/util')
// en cuatro sitios mas, pero como el modulo ya se carga de forma estatica ese await
// no ahorraba nada: Vite lo avisa con INEFFECTIVE_DYNAMIC_IMPORT.
import { fetchFile } from '@ffmpeg/util';
import { estimarDuracionMontaje } from './estimacionMontaje';
import NotasVozPanel from './NotasVozPanel';

// Se restaura la sesión guardada al arrancar: las claves locales y el
// IndexedDB se leen en los efectos de montaje (ver abajo). No se borra nada
// aquí para que al recargar los datos sigan disponibles.

const pathTrianguloRedondeado = (p1, p2, p3, radio) => {
  const v = [p1, p2, p3];
  const s = [];
  for (let i = 0; i < 3; i++) {
    const c = v[i];
    const a = v[(i + 2) % 3];
    const b = v[(i + 1) % 3];
    const la = Math.hypot(a.x - c.x, a.y - c.y);
    const lb = Math.hypot(b.x - c.x, b.y - c.y);
    const k = Math.min(radio, la / 2, lb / 2);
    const ua = { x: (a.x - c.x) / (la || 1), y: (a.y - c.y) / (la || 1) };
    const ub = { x: (b.x - c.x) / (lb || 1), y: (b.y - c.y) / (lb || 1) };
    s.push({ in: { x: c.x + ua.x * k, y: c.y + ua.y * k }, ctrl: c, out: { x: c.x + ub.x * k, y: c.y + ub.y * k } });
  }
  let d = `M ${s[0].in.x} ${s[0].in.y}`;
  for (let i = 0; i < 3; i++) {
    d += ` Q ${s[i].ctrl.x} ${s[i].ctrl.y} ${s[i].out.x} ${s[i].out.y}`;
    const nx = s[(i + 1) % 3];
    d += ` L ${nx.in.x} ${nx.in.y}`;
  }
  return d + ' Z';
};

const puntoEnElipse = (el, dim, angGrados, factorE = 1) => {
  const erx = (el.rx ?? 0.08) * dim.w * factorE;
  const ery = (el.ry ?? 0.08) * dim.h * factorE;
  const rad = angGrados * Math.PI / 180;
  return { x: el.x * dim.w + Math.cos(rad) * erx, y: el.y * dim.h + Math.sin(rad) * ery };
};

const interseccionLineaElipse = (de, hacia, dim) => {
  const dx = (hacia.x - de.x) * dim.w, dy = (hacia.y - de.y) * dim.h;
  const arx = (de.rx ?? 0.08) * dim.w, ary = (de.ry ?? 0.08) * dim.h;
  const dist = Math.hypot(dx, dy);
  if (dist <= 0.001 || arx <= 0.001 || ary <= 0.001) return null;
  const t = 1 / Math.sqrt(Math.pow(dx / arx, 2) + Math.pow(dy / ary, 2));
  return { x: de.x * dim.w + dx * t, y: de.y * dim.h + dy * t };
};

function TratamientoApp({ videoInicial }) {
  const [archivo, setArchivo] = useState(null);
  const [videoUrl, setVideoUrl] = useState('');
  const [archivoCortes, setArchivoCortes] = useState(null);
  const [videoUrlCortes, setVideoUrlCortes] = useState('');
  const [cortesArchivo, setCortesArchivo] = useState(null);
  const [cortesVideoUrl, setCortesVideoUrl] = useState('');
  const [tiempoCortes, setTiempoCortes] = useState(0);
  const [durCortes, setDurCortes] = useState(0);
  const [isFullscreen, setIsFullscreen] = useState(false);
  // Arranca siempre en Base de datos, tambien al recargar la pagina. El nombre
// tiene que coincidir exactamente con el de la hoja en 'hojas', que es donde
// se decide que se dibuja.
const [hoja, setHoja] = useState('Base de datos');
  const [progreso, setProgreso] = useState(0);
  const [duracion, setDuracion] = useState(0);
  const [reproduciendo, setReproduciendo] = useState(false);
  const [capturas, setCapturas] = useState([]);
  const [capturaSeleccionada, setCapturaSeleccionada] = useState(null);
  const [capturaGuardada, setCapturaGuardada] = useState(null);
  const [capturaDuracion, setCapturaDuracion] = useState(null);
  const [fotoCompleta, setFotoCompleta] = useState(false);
  const [figuras, setFiguras] = useState([]);
  const [figuraSeleccionada, setFiguraSeleccionada] = useState(null);
  const [menuFigura, setMenuFigura] = useState(null); // menú contextual (botón derecho) sobre una figura en Edición
  const [figuraCopiada, setFiguraCopiada] = useState(null); // figura pendiente de pegar con un clic
  const [imgDim, setImgDim] = useState(null);
  const [clipActivo, setClipActivo] = useState(null);
  const [arrastrandoMarcaId, setArrastrandoMarcaId] = useState(null);
  const [arrastrePos, setArrastrePos] = useState(null);
  const [aviso, setAviso] = useState(null);
  const [quitandoAudio, setQuitandoAudio] = useState(false);
  const esVideoFile = (f) => !!(f && ((f.type || '').startsWith('video/') || /\.(mp4|m4v|mov|webm|mkv|avi|ogv)$/i.test(f.name || '')));
  // Todo vídeo que entra en la app se guarda SIN pista de audio. Si no se
  // puede quitar, NO se carga el vídeo: nunca entra un archivo con audio.
  const prepararVideoSinAudio = async (file) => {
    if (!esVideoFile(file)) return file;
    setQuitandoAudio(true);
    try {
      const ext = /\.(mp4|m4v|mov)$/i.test(file.name || '') || /mp4/i.test(file.type || '') ? 'mp4' : 'webm';
      const base = (file.name || 'video').replace(/\.[^.]+$/, '') || 'video';
      const blob = await quitarAudioVideo(file, ext);
      console.info('[sin audio] ' + (file.name || 'video') + ': ' + file.size + ' → ' + blob.size + ' bytes');
      return new File([blob], `${base}.${ext}`, { type: blob.type || file.type });
    } catch (e) {
      console.error('No se pudo quitar la pista de audio', e);
      setAviso('No se pudo quitar la pista de audio al vídeo «' + (file.name || 'video') + '». No se ha cargado.');
      return null;
    } finally {
      setQuitandoAudio(false);
    }
  };
  // Aviso de la copia del vídeo a la carpeta del servidor: se enseña pegado a
  // la tabla de la hoja Base de datos, no como ventana emergente, para que no
  // interrumpa al cargar los vídeos.
  const [avisoCopia, setAvisoCopia] = useState(null);
  const [serverOn, setServerOn] = useState(null);
  const comprobarServidor = async () => {
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => { try { ctl.abort(); } catch (_) {} }, 3000);
      const r = await fetch('http://localhost:3001/api/cortar', { signal: ctl.signal });
      clearTimeout(t);
      setServerOn(!!r.ok);
    } catch (_) { setServerOn(false); }
  };
  useEffect(() => {
    comprobarServidor();
    // Al recargar se empieza de cero: lo que se hubiese copiado a la carpeta
    // del servidor se borra antes de cargar nada.
    try { borrarVideosCopiados(); } catch (_) {}
    // FFmpeg se carga solo cuando se necesita (quitarAudioVideo / trim /
    // framesToVideo). Cargar el WASM al arrancar reservaba varios GB de
    // espacio mapeado y hacía que el navegador cerrase la pestaña con
    // OUT_OF_MEMORY nada más abrir la app.
    const iv = setInterval(comprobarServidor, 10000);
    return () => clearInterval(iv);
  }, []);
  const [exportando, setExportando] = useState(false);
  const [progresoExport, setProgresoExport] = useState(0);
  const [nombreVideo, setNombreVideo] = useState('');
  const [progresoVideo, setProgresoVideo] = useState(0);
  const [progresoRegen, setProgresoRegen] = useState(null);
  const [abrirCarpetaAlOK, setAbrirCarpetaAlOK] = useState(false);
  const [modoPolilinea, setModoPolilinea] = useState(false);
  const [puntosPolilinea, setPuntosPolilinea] = useState([]);
  const [modoCuadrado, setModoCuadrado] = useState(false);
  const [puntosCuadrado, setPuntosCuadrado] = useState([]);
  const [cortes, setCortes] = useState([]);
  const [duracionCortes, setDuracionCortes] = useState({});
  const [nombreCortes, setNombreCortes] = useState({});
  const [accionCortes, setAccionCortes] = useState({});
  const [filtroAccionCortes, setFiltroAccionCortes] = useState('');
  // Desfase de sincronizacion del video (minutos de PARTIDO -> minutos de VIDEO)
  // que trae el archivo. En la hoja CORTES el tiempo se muestra en minuto de
  // PARTIDO: se le resta el offset de su parte.
  const [offsetCortes, setOffsetCortes] = useState({ off1: null, off2: null, seg2: null });
  const [selPeriodo, setSelPeriodo] = useState(null); // 'ct-ini' | 'ct-fin'
  const [corteNumAzul, setCorteNumAzul] = useState({});
  const toggleCorteNumAzul = (k) => setCorteNumAzul(prev => { const c = { ...prev }; if (c[k]) delete c[k]; else c[k] = true; return c; });
  // Un corte se marca con una sola clave, compartida por las hojas CORTES y
  // MONTAJE, para que el circulo azul se vea igual en las dos. Las filas sin
  // inicio (imagenes, transiciones) usan su propia clave; las notas usan n+numero.
  const claveNumCorte = (fila) => {
    if (!fila) return 'm' + undefined;
    if (fila.tipo === 'nota' && fila.notaNumero != null) return 'n' + fila.notaNumero;
    return fila.inicio != null ? 'c' + fila.inicio : 'm' + fila.id;
  };
  const claveNumNota = (nota) => 'n' + (nota && nota.numero != null ? nota.numero : '');
  // Convierte el minuto de partido de una nota a segundos de vídeo usando offsetCortes.
  const videoSegsDeNota = (nota) => {
    if (!nota) return null;
    const secs = parsearTiempo(nota.minuto);
    if (secs == null) return null;
    const { off1, off2, seg2 } = offsetCortes || {};
    const hay = off1 != null || off2 != null;
    const f1 = off1 != null ? off1 : (off2 != null ? off2 : 0);
    const f2 = off2 != null ? off2 : f1;
    const off = hay ? ((seg2 != null && secs >= seg2) ? f2 : f1) : 0;
    return Math.max(0, secs + off);
  };
  // Construye la fila de Montaje de una nota (inicio/fin en segundos de vídeo).
  const filaMontajeDeNota = (nota) => {
    if (!nota) return null;
    const ini = videoSegsDeNota(nota);
    if (ini == null) return null;
    const dur = 10;
    const texto = (nota.texto || nota.nota || '').trim();
    return { id: Date.now() + Math.floor(Math.random() * 1000), tipo: 'nota', notaNumero: nota.numero, notaMinuto: nota.minuto || '', videoUrl: null, concepto: `NOTA ${nota.numero ?? ''}`.trim(), accion: texto, inicio: ini, fin: ini + dur, duracion: dur, numCorte: nota.numero };
  };
  const pasarNotaAMontaje = (nota) => {
    if (!nota) return;
    setFilasMontaje(prev => {
      if (prev.some(f => f && f.tipo === 'nota' && f.notaNumero === nota.numero)) return prev;
      const fila = filaMontajeDeNota(nota);
      return fila ? [...prev, fila] : prev;
    });
  };
  // Construye la fila de Montaje de un corte. Devuelve null si ya está en la hoja.
  const filaMontajeDeCorte = (ct) => {
    const ord = [...cortes].sort((a, b) => b - a);
    const dur = duracionCortes[String(ct)] ?? 15;
    const nombre = (nombreCortes[String(ct)] || '').trim() || `P${ord.length - ord.indexOf(ct)}`;
    const accion = (accionCortes[String(ct)] || '').trim();
    const ini = Math.max(0, ct);
    const fin = ini + dur;
    if (filasMontaje.some(f => f.inicio === ini && f.fin === fin)) return null;
    return { id: Date.now() + ini, videoUrl: null, concepto: nombre, accion, inicio: ini, fin, duracion: dur, numCorte: ord.length - ord.indexOf(ct) };
  };
  // Orden fijo de colocación de acciones al cargar cortes en Montaje.
  const ORDEN_ACCIONES_MONTAJE = ['INICIO PROPIO', 'CENTRO IZQUIERDA', 'CENTRO DERECHA', 'TIRO AREA', 'TIRO DERECHA', 'TIRO IZQUIERDA', 'TRANSICION', 'INICIO RIVAL', 'CORNER DERECHA', 'CORNER IZQUIERDA', 'RIVAL CORNER DERECHA', 'RIVAL CORNER IZQUIERDA', 'GOL', 'GOL RIVAL'];
  // Pasa una lista de cortes a la hoja Montaje, sin cambiar de hoja.
  // Las lineas se agrupan por tipo de accion (orden fijo) y se ajustan
  // para que una empiece donde acaba la siguiente (sin huecos).
  const pasarCortesAMontaje = (lista) => {
    const nuevas = lista.map(filaMontajeDeCorte).filter(Boolean);
    if (nuevas.length === 0) { setAviso('Ese corte ya está en Montaje'); return; }
    const peso = (acc) => {
      const ix = ORDEN_ACCIONES_MONTAJE.indexOf((acc || '').trim().toUpperCase());
      return ix === -1 ? ORDEN_ACCIONES_MONTAJE.length : ix;
    };
    nuevas.sort((a, b) => {
      const pa = peso(a.accion);
      const pb = peso(b.accion);
      if (pa !== pb) return pa - pb;
      const aa = (a.accion || '').trim();
      const bb = (b.accion || '').trim();
      if (aa !== bb) return aa.localeCompare(bb, 'es');
      return a.inicio - b.inicio;
    });
    setFilasMontaje(prev => [...prev, ...nuevas]);
    setDuracionCortes(prev => {
      const c = { ...prev };
      nuevas.forEach(f => { c[String(f.inicio)] = f.duracion; });
      return c;
    });
  };
  const [cortesEditados, setCortesEditados] = useState({});
  const [fotoPorCorte, setFotoPorCorte] = useState({});
  // Borra un corte y todos sus datos asociados (duración, nombre, acción, edición y foto).
  const borrarCorte = (ct) => {
    const k = String(ct);
    setCortes(prev => prev.filter(x => x !== ct));
    setDuracionCortes(prev => { const c = { ...prev }; delete c[k]; return c; });
    setNombreCortes(prev => { const c = { ...prev }; delete c[k]; return c; });
    setAccionCortes(prev => { const c = { ...prev }; delete c[k]; return c; });
    setCortesEditados(prev => { const c = { ...prev }; delete c[k]; return c; });
    setFotoPorCorte(prev => { const c = { ...prev }; delete c[k]; return c; });
    setCorteNumAzul(prev => { const c = { ...prev }; delete c['c' + k]; return c; });
    setSelPeriodo(prev => (prev === `${k}-ini` || prev === `${k}-fin`) ? null : prev);
  };
  const [generandoClip, setGenerandoClip] = useState(null);
  const [progresoClips, setProgresoClips] = useState({});
  const [filasMontaje, setFilasMontaje] = useState([]);
  const clipsDurCargadosRef = useRef(new Set());
  useEffect(() => {
    for (const f of filasMontaje) {
      if (f && f.videoUrl && !(Number(f.duracion) > 0) && !clipsDurCargadosRef.current.has(f.id)) {
        clipsDurCargadosRef.current.add(f.id);
        const intentar = (intentos) => {
          duracionDeVideo(f.videoUrl).then((d) => {
            if (d > 0) {
              setFilasMontaje(prev => prev.map(x => (x.id === f.id && !(Number(x.duracion) > 0)) ? { ...x, duracion: d } : x));
            } else if (intentos > 0) {
              setTimeout(() => intentar(intentos - 1), 2000);
            } else {
              clipsDurCargadosRef.current.delete(f.id);
            }
          }).catch(() => {
            if (intentos > 0) setTimeout(() => intentar(intentos - 1), 2000);
            else clipsDurCargadosRef.current.delete(f.id);
          });
        };
        intentar(3);
      }
    }
  }, [filasMontaje]);  // Las marcas de los numeros no viajan en los archivos, asi que se recalculan a
  // partir de las filas de Montaje: un corte esta marcado si y solo si esta en la
  // hoja. Asi el circulo azul se ve igual en CORTES y en MONTAJE, aparece solo al
  // cargar un resumen, y desaparece en CORTES en cuanto se borra la fila en
  // MONTAJE. Las tres vias para marcar (clic en el numero, clic en Montaje y
  // SELEC. TODO) pasan ademas el corte a Montaje, que es lo que hace que las tres
  // encajen. Se declara aqui porque la dependencia se evalua al renderizar y
  // filasMontaje se define mas abajo.
  useEffect(() => {
    const marcadas = {};
    for (const f of (filasMontaje || [])) {
      if (!f) continue;
      marcadas[claveNumCorte(f)] = true;
    }
    setCorteNumAzul(prev => {
      const claves = Object.keys(prev);
      if (claves.length === Object.keys(marcadas).length && claves.every(k => marcadas[k])) return prev;
      return marcadas;
    });
  }, [filasMontaje]);

  const [videosBD, setVideosBD] = useState([]);
  const [selVideoBD, setSelVideoBD] = useState(null);
  const [archivosBD, setArchivosBD] = useState(() => { try { return JSON.parse(localStorage.getItem('bd_archivos') || '[]'); } catch (_) { return []; } });
  const [notasVoz, setNotasVoz] = useState([]);
  useEffect(() => { try { localStorage.setItem('bd_archivos', JSON.stringify(archivosBD)); } catch (_) {} }, [archivosBD]);
const [previewMontaje, setPreviewMontaje] = useState(null);
const previewVideoRef = useRef(null);
const deseaPlayPreviewRef = useRef(false);
const [fasePreview, setFasePreview] = useState('base');
const prevTPreviewRef = useRef(null);
const retomarEnRef = useRef(null);
const animTimerRef = useRef(null);
const animActualRef = useRef(null);
const animMostradasRef = useRef(new Set());
const limpiarTimerAnim = () => { if (animTimerRef.current) { clearTimeout(animTimerRef.current); animTimerRef.current = null; } };
const [previewT, setPreviewT] = useState(null);
const [previewDur, setPreviewDur] = useState(0);
const [previewPlaying, setPreviewPlaying] = useState(false);
// Ancho del panel de previsualización de Montaje. Se puede agrandar arrastrando
// la esquina inferior derecha; se guarda en localStorage para que al volver se
// quede como se dejó.
const [previewAncho, setPreviewAncho] = useState(() => { try { return Number(localStorage.getItem('preview_ancho_montaje')) || 380; } catch (_) { return 380; } });
// Posición fija del panel de previsualización en pantalla. Se arrastra desde la
// barra superior y se guarda para que al volver quede donde se dejó.
const [previewPos, setPreviewPos] = useState(() => { try { const g = JSON.parse(localStorage.getItem('preview_pos_montaje') || 'null'); return g && g.x != null ? g : { x: null, y: null }; } catch (_) { return { x: null, y: null }; } });
const arrastrePreviewRef = useRef(null);
const [lineasSelMontaje, setLineasSelMontaje] = useState({});
const [lineaArrastre, setLineaArrastre] = useState(null);
  const arrastreRecienteRef = useRef(false);
const lineaArrastrandoRef = useRef(false);
const [filaSelMontaje, setFilaSelMontaje] = useState(null);
  const [selPeriodoMontaje, setSelPeriodoMontaje] = useState('');
  const [filaArrastrando, setFilaArrastrando] = useState(null);
  const [filaSeleccionada, setFilaSeleccionada] = useState(null);
  const [descargandoMontaje, setDescargandoMontaje] = useState(false);
  const [progresoDescarga, setProgresoDescarga] = useState(0);
  const [ultimoVideo, setUltimoVideo] = useState(null);
  const [optimizando, setOptimizando] = useState(false);
  const [progresoOpt, setProgresoOpt] = useState(0);
  // Si la exportacion actual tiene segunda fase (optimizar con ffmpeg) la barra
  // se reparte: grabacion 0-50 y optimizacion 50-100. Sin segunda fase ocupa la
  // barra entera.
  const [optimaEnDosFases, setOptimaEnDosFases] = useState(false);
  const [informeDescarga, setInformeDescarga] = useState('');
  // Diagnóstico en vivo de la descarga (fase + hora + memoria JS): si la
  // pestaña se queda pillada, lo último que ponga dice dónde. Se actualiza
  // una vez por segundo para no competir con la grabación.
  const [textoDiag, setTextoDiag] = useState('');
  const diagFaseRef = useRef('');
  const diagTimerRef = useRef(null);
  // Cancelación de la descarga en curso: lo pone el botón Cancelar y lo
  // consultan las fases largas (ticks, subidas, recorte, reindexado).
  const cancelarDescargaRef = useRef(false);
  // XHR del montaje en el servidor, para abortarlo al cancelar.
  const xhrDescargaRef = useRef(null);
  const diagFase = (f) => {
    try { diagFaseRef.current = f; } catch (_) {}
  };
  const diagIniciar = () => {
    // Sin intervalo: la línea de diagnóstico en vivo se quitó de la vista.
    try { if (diagTimerRef.current) clearInterval(diagTimerRef.current); } catch (_) {}
    diagTimerRef.current = null;
  };
  const diagParar = () => {
    try { if (diagTimerRef.current) clearInterval(diagTimerRef.current); } catch (_) {}
    diagTimerRef.current = null;
    try { setTextoDiag(''); } catch (_) {}
  };
  const pctDescargaTotal = () => (optimizando
    ? 50 + Math.round((progresoOpt || 0) / 2)
    : Math.round((optimaEnDosFases ? (progresoDescarga || 0) / 2 : (progresoDescarga || 0))));
  const [showTransiciones, setShowTransiciones] = useState(false);
  const [todasTrans, setTodasTrans] = useState(false);
  const [showModalDescarga, setShowModalDescarga] = useState(false);
  const [modeloTransSel, setModeloTransSel] = useState(null);
  const [durTrans, setDurTrans] = useState({ crossfade: 2, negro: 1, flash: 0.5, 'slide-left': 1, 'slide-right': 1, 'zoom-in': 1, wipe: 1 });

  const datosCortes = () => ({
    cortes: [...cortes].sort((a, b) => a - b),
    duracionCortes: { ...duracionCortes },
    nombreCortes: { ...nombreCortes },
    accionCortes: { ...accionCortes },
    cortesEditados: { ...cortesEditados },
    fotoPorCorte: { ...fotoPorCorte },
    // Las notas de voz viajan con el audio (dataUrl) para que el Guardar de
    // Cortes y la sesión no pierdan las notas importadas.
    notasVoz: (notasVoz || []).map(n => ({ ...n }))
  });
  // Los tiempos se guardan en minutos de VIDEO; los offsets van solo para poder
  // mostrar el minuto de PARTIDO al volver a cargar el archivo (cortesEnVideo).
  const syncCortes = () => ({
    videoTimeOffset: offsetCortes.off1,
    videoTimeOffset2: offsetCortes.off2,
    segundaParteDesde: offsetCortes.seg2,
    cortesEnVideo: (offsetCortes.off1 != null || offsetCortes.off2 != null)
  });

  const normalizarFiguras = (lista) => {
    const arr = Array.isArray(lista) ? lista : [];
    const vistos = new Set();
    const base = Date.now();
    return arr
      .filter(f => f && typeof f === 'object' && typeof f.tipo === 'string')
      .map((f, i) => {
        let id = f.id;
        if (id == null || vistos.has(id)) id = base + i * 997 + Math.floor(Math.random() * 997);
        vistos.add(id);
        const c = f.crecimiento;
        return { ...f, id, crecimiento: (typeof c === 'number' && Number.isFinite(c)) ? c : 1 };
      });
  };
  const videoBlobADataUrl = (url) => new Promise((res) => {
    if (!url || typeof url !== 'string' || !url.startsWith('blob:')) { res(null); return; }
    fetch(url).then(r => r.blob()).then(b => {
      if (!b || b.size === 0) { res(null); return; }
      const fr = new FileReader();
      fr.onload = () => res(typeof fr.result === 'string' ? fr.result : null);
      fr.onerror = () => res(null);
      fr.readAsDataURL(b);
    }).catch(() => res(null));
  });
  const dataUrlAVideoBlobUrl = async (dataUrl) => {
    if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:video')) return null;
    try {
      const r = await fetch(dataUrl);
      const b = await r.blob();
      if (!b || b.size === 0) return null;
      return URL.createObjectURL(b);
    } catch (_) { return null; }
  };
  // Un vídeo incrustado en base64 ocupa ~1,33x su tamaño y además se copia al
  // hacer JSON.stringify y al crear el Blob. A partir de este tamaño se guarda
  // en IndexedDB y el export guarda solo una clave, para no agotar la memoria
  // del navegador (antes la pestaña se quedaba en blanco al exportar).
  const LIMITE_VIDEO_INCRUSTADO = 20 * 1024 * 1024;
  // El mismo base64 (capturas, fotos, fotoPorCorte, filas…) aparece repetido
  // muchas veces en el estado. Si se serializa tal cual, el JSON multiplica
  // su tamaño (el export de un partido pasa de ~49 MB únicos a ~135 MB) y el
  // navegador se queda sin memoria al descargarlo. Se sustituye cada dato por
  // un token, se serializa el esqueleto y se ensambla el Blob con cada dato
  // una sola vez. El JSON resultante es idéntico, pero mucho más pequeño.
  const TOKEN_DEDUP = '__TRATAMIENTO_DEDUP_7c1e_';
  const dedupParaExport = (obj) => {
    const datos = [];
    const vistos = new Map();
    const token = (s) => {
      let t = vistos.get(s);
      if (t === undefined) {
        t = TOKEN_DEDUP + datos.length + '__';
        datos.push(s);
        vistos.set(s, t);
      }
      return t;
    };
    const walk = (v) => {
      if (typeof v === 'string') return (v.length > 100 && v.startsWith('data:')) ? token(v) : v;
      if (Array.isArray(v)) return v.map(walk);
      if (v && typeof v === 'object') {
        const o = {};
        for (const k of Object.keys(v)) o[k] = walk(v[k]);
        return o;
      }
      return v;
    };
    return { esqueleto: walk(obj), datos };
  };
  const videoParaExport = async (url, cache, nombre) => {
    if (!url || typeof url !== 'string' || !url.startsWith('blob:')) return {};
    if (cache.has(url)) return cache.get(url);
    let blob = null;
    try {
      const r = await fetch(url);
      blob = await r.blob();
    } catch (_) { return {}; }
    if (!blob || !blob.size) return {};
    let out = {};
    if (blob.size <= LIMITE_VIDEO_INCRUSTADO) {
      const dataUrl = await new Promise((res) => {
        const fr = new FileReader();
        fr.onload = () => res(typeof fr.result === 'string' ? fr.result : null);
        fr.onerror = () => res(null);
        fr.readAsDataURL(blob);
      });
      if (dataUrl) out = { videoDataUrl: dataUrl };
    } else {
      const key = `exp_${Date.now()}_${Math.floor(Math.random() * 1000000)}`;
      if (await guardarBlobVideoExport(key, blob)) {
        out = { videoBlobKey: key, videoNombre: nombre || null, videoTamano: blob.size, videoTipo: blob.type || null };
      }
    }
    cache.set(url, out);
    return out;
  };

  const aplicarCortes = async (data) => {
    if (!data || !Array.isArray(data.cortes)) throw new Error('Archivo no válido');
    const lista = data.cortes.filter((c) => Number.isFinite(Number(c))).map((c) => Number(c)).sort((a, b) => a - b);
    const objStr = (o) => (o && typeof o === 'object' ? { ...o } : {});
    setCortes(lista);
    setDuracionCortes(objStr(data.duracionCortes));
    setNombreCortes(objStr(data.nombreCortes));
    setAccionCortes(objStr(data.accionCortes));
    setCortesEditados(objStr(data.cortesEditados));
    setFotoPorCorte(objStr(data.fotoPorCorte));
    if (Array.isArray(data.notasVoz)) setNotasVoz(data.notasVoz);
    if (Array.isArray(data.fotos)) {
      const limpias = await Promise.all(
        data.fotos.filter(f => f && f.id != null && f.dataUrl).map(async (f) => {
          const videoUrl = await dataUrlAVideoBlobUrl(f.videoDataUrl);
          const { videoDataUrl: _, ...resto } = f;
          return { ...resto, videoUrl };
        })
      );
      const exentas = new Set([data?.edicion?.captura?.id, data?.capturaSeleccionadaId].filter(id => id != null));
      const esFantasma = (c) => c && (c.figuras == null || (Array.isArray(c.figuras) && c.figuras.length === 0)) && !c.videoUrl && c.insertarEn == null && !exentas.has(c.id);
      setCapturas(prev => {
        const copia = [...prev];
        limpias.forEach(limpia => {
          const ix = copia.findIndex(c => c.id === limpia.id);
          if (ix >= 0) copia[ix] = limpia; else copia.push(limpia);
        });
        return copia.filter(c => !esFantasma(c));
      });
    }
  };

  const exportarCortes = async () => {
    try {
      let capturaConImagen = null;
      if (capturaSeleccionada) {
        capturaConImagen = { ...capturaSeleccionada, videoUrl: null };
        capturaConImagen.imagenEditada = await componerImagenEditada(capturaConImagen.baseDataUrl || capturaConImagen.dataUrl, figuras);
      }
      const idsFotos = new Set(Object.values(fotoPorCorte || {}).flatMap(v => (Array.isArray(v) ? v : [v])).map(v => (v && typeof v === 'object' ? v.capturaId : v)).filter(v => v != null));
      const fotos = await Promise.all(
        (capturas || [])
          .filter(c => c && idsFotos.has(c.id) && c.dataUrl)
          .map(async (c) => ({ ...c, videoUrl: null, videoDataUrl: await videoBlobADataUrl(c.videoUrl) }))
      );
      if (capturaConImagen) {
        capturaConImagen.videoDataUrl = await videoBlobADataUrl(capturaSeleccionada.videoUrl);
        if (!fotos.some(f => f.id === capturaConImagen.id)) fotos.push(capturaConImagen);
      }
      const blob = new Blob([JSON.stringify({ app: 'tratamiento-dibujos-cortes', version: 3, guardado: new Date().toISOString(), ...datosCortes(), ...syncCortes(), fotos, edicion: { figuras: [...figuras], capturaSeleccionadaId: capturaSeleccionada ? capturaSeleccionada.id : null, captura: capturaConImagen } }, null, 2)], { type: 'application/json' });
      const baseVideo = (archivoCortes && archivoCortes.name ? String(archivoCortes.name).replace(/\.[^.]+$/, '') : null) || (archivo && archivo.name ? String(archivo.name).replace(/\.[^.]+$/, '') : null) || 'cortes';
      const nombreArchivo = `${baseVideo}.json`;
      // Usa el mismo guardado que el export de montaje: en Chromium escribe
      // directamente en el archivo elegido, así que no falla con JSON grandes
      // (fotos/base64) como podía hacerlo un blob: con revoke a los 3 s.
      await descargarJson(blob, nombreArchivo);
    } catch (e) {
      console.error('Error al exportar los cortes', e);
      window.alert('No se pudieron exportar los cortes: ' + (e?.message || e));
    }
  };

  // Registra el archivo de cortes en la tabla de la hoja Base de datos, para
  // que se vea que se ha leído y cuántos cortes contiene.
  const registrarCortesEnBD = (file, n) => {
    if (!file) return;
    setArchivosBD(prev => {
      const reg = { id: Date.now(), nombre: file.name, nFilas: n };
      const ix = prev.findIndex(x => x.nombre === file.name);
      if (ix >= 0) { const copy = [...prev]; copy[ix] = reg; return copy; }
      return [...prev, reg];
    });
  };
  // Aplica un archivo de cortes ya parseado. Lo usan tanto el import directo
  // como la carga de .json desde la hoja Base de datos.
  const aplicarArchivoCortes = async (data, file) => {
    await aplicarCortes(data);
    if (data.edicion) {
      const cap = data.edicion.captura;
      if (cap && cap.dataUrl) {
        const videoUrl = await dataUrlAVideoBlobUrl(cap.videoDataUrl);
        const { videoDataUrl: _, ...restoCap } = cap;
        const limpia = { ...restoCap, videoUrl };
        setCapturas(prev => prev.some(c => c.id === limpia.id) ? prev.map(c => c.id === limpia.id ? limpia : c) : [...prev, limpia]);
        setCapturaSeleccionada(limpia);
        setFiguras(normalizarFiguras(Array.isArray(data.edicion.figuras) ? data.edicion.figuras : limpia.figuras));
      } else if (Array.isArray(data.edicion.figuras)) {
        setFiguras(normalizarFiguras(data.edicion.figuras));
      }
      setFiguraSeleccionada(null);
      setImgDim(null);
    }
    registrarCortesEnBD(file, Array.isArray(data.cortes) ? data.cortes.length : 0);
    setAviso('Cortes recuperados');
  };

  const importarCortes = (file) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const data = JSON.parse(reader.result);
        await aplicarArchivoCortes(data, file);
      } catch (e) {
        console.error('Error al importar los cortes', e);
        window.alert('No se pudieron importar los cortes: ' + (e?.message || e));
      }
    };
    reader.readAsText(file);
  };

    useEffect(() => {
    if (!capturaSeleccionada) return;
    const id = capturaSeleccionada.id;
    setCapturas(prev => {
      const ix = prev.findIndex(c => c.id === id);
      if (ix < 0) return prev;
      if (prev[ix].figuras === figuras) return prev;
      const copia = [...prev];
      copia[ix] = { ...copia[ix], figuras };
      return copia;
    });
  }, [figuras]);

  const SESION_KEY = 'sesion';
  const sesionListaRef = useRef(false);
  const estadoSesionRef = useRef(null);
  const idbAbrir = () => new Promise((resolve, reject) => {
    try {
      const req = indexedDB.open('tratamiento-dibujos', 1);
      req.onupgradeneeded = () => { try { req.result.createObjectStore('kv'); } catch (_) {} };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    } catch (e) { reject(e); }
  });
  const idbPoner = async (valor) => {
    const db = await idbAbrir();
    await new Promise((resolve, reject) => {
      const tx = db.transaction('kv', 'readwrite');
      tx.objectStore('kv').put(valor, SESION_KEY);
      tx.oncomplete = () => { try { db.close(); } catch (_) {} resolve(); };
      tx.onerror = () => reject(tx.error);
    });
  };
  const idbLeer = async () => {
    const db = await idbAbrir();
    const valor = await new Promise((resolve, reject) => {
      const tx = db.transaction('kv', 'readonly');
      const rq = tx.objectStore('kv').get(SESION_KEY);
      rq.onsuccess = () => resolve(rq.result);
      rq.onerror = () => reject(rq.error);
    });
    try { db.close(); } catch (_) {}
    return valor;
  };
  const VIDEO_PP_KEY = 'video-presentacion';
  const VIDEO_CORTES_KEY = 'video-cortes';
  const videoGuardadoRef = useRef({ ppal: null, cortes: null });
  const idbPonerKV = async (clave, valor) => {
    const db = await idbAbrir();
    await new Promise((resolve, reject) => {
      const tx = db.transaction('kv', 'readwrite');
      tx.objectStore('kv').put(valor, clave);
      tx.oncomplete = () => { try { db.close(); } catch (_) {} resolve(); };
      tx.onerror = () => reject(tx.error);
    });
  };
  const idbLeerKV = async (clave) => {
    const db = await idbAbrir();
    const valor = await new Promise((resolve, reject) => {
      const tx = db.transaction('kv', 'readonly');
      const rq = tx.objectStore('kv').get(clave);
      rq.onsuccess = () => resolve(rq.result);
      rq.onerror = () => reject(rq.error);
    });
    try { db.close(); } catch (_) {}
    return valor;
  };
  useEffect(() => {
    if (!videoUrl || typeof videoUrl !== 'string' || !videoUrl.startsWith('blob:')) return;
    if (videoGuardadoRef.current.ppal === videoUrl) return;
    videoGuardadoRef.current.ppal = videoUrl;
    // El nombre se captura AHORA, con el videoUrl de este render: leer
    // `archivo` tras el fetch (de ~1 GB, tarda un minuto) emparejaba los
    // bytes con un nombre ya cambiado y envenenaba la caché del servidor.
    const nombreGuardado = (archivo && archivo.name) || 'video';
    let cancelado = false;
    (async () => {
      try {
        const r = await fetch(videoUrl);
        const b = await r.blob();
        if (cancelado || !b || !b.size) return;
        await idbPonerKV(VIDEO_PP_KEY, { blob: b, nombre: nombreGuardado });
      } catch (_) {}
    })();
    return () => { cancelado = true; };
  }, [videoUrl]);
  const construirFotoSesion = () => ({
    v: 1,
    guardado: Date.now(),
    capturas: (capturas || []).filter(c => c && c.dataUrl).map(c => ({ ...c, videoUrl: null })),
    capturaSeleccionadaId: capturaSeleccionada ? capturaSeleccionada.id : null,
    figuras: [...figuras],
    ...datosCortes()
  });
  useEffect(() => {
    estadoSesionRef.current = construirFotoSesion();
  });
  useEffect(() => {
    if (!sesionListaRef.current) return;
    const t = setTimeout(() => {
      const foto = estadoSesionRef.current;
      if (foto) { try { idbPoner(foto).catch(() => {}); } catch (_) {} }
    }, 2000);
    return () => clearTimeout(t);
  }, [capturas, cortes, figuras, duracionCortes, nombreCortes, cortesEditados, fotoPorCorte, capturaSeleccionada]);
  useEffect(() => {
    const alOcultar = () => {
      if (document.visibilityState !== 'hidden') return;
      if (!sesionListaRef.current) return;
      const foto = estadoSesionRef.current;
      if (foto) { try { idbPoner(foto).catch(() => {}); } catch (_) {} }
    };
    document.addEventListener('visibilitychange', alOcultar);
    return () => document.removeEventListener('visibilitychange', alOcultar);
  }, []);
  useEffect(() => {
    if (!videoUrl) return;
    const onKey = (e) => {
      if (e.repeat) return;
      const tag = (document.activeElement && document.activeElement.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      const v = videoRef.current;
      if (!v) return;
      if (e.key === 'ArrowRight') { try { v.currentTime = Math.min(v.duration || Infinity, v.currentTime + 5); } catch (_) {} e.preventDefault(); e.stopPropagation(); }
      else if (e.key === 'ArrowLeft') { try { v.currentTime = Math.max(0, v.currentTime - 5); } catch (_) {} e.preventDefault(); e.stopPropagation(); }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [videoUrl]);
  // Al arrancar se restaura lo guardado (sesión, vídeo principal, cortes) en
  // vez de vaciarlo, para que al recargar no se pierdan los datos. Todo va
  // protegido con try/catch para que un fallo de restauración no deje la
  // pantalla en blanco.
  useEffect(() => {
    (async () => {
      try {
        const s = await idbLeer();
        if (s && Array.isArray(s.capturas) && s.capturas.length > 0) {
          setCapturas(prev => {
            const prevById = new Map((prev || []).map(c => [c && c.id, c]));
            return s.capturas.map(c => {
              const p = prevById.get(c && c.id);
              if (p && p.videoUrl && !c.videoUrl) return { ...c, videoUrl: p.videoUrl, duracionAnim: p.duracionAnim };
              return c;
            });
          });
          try { await aplicarCortes(s); } catch (_) {}
          if (Array.isArray(s.figuras)) setFiguras(normalizarFiguras(s.figuras));
          const sel = (s.capturas || []).find(c => c.id === s.capturaSeleccionadaId) || null;
          if (sel) {
            setCapturaSeleccionada(prevSel => {
              if (prevSel && prevSel.id === sel.id && prevSel.videoUrl && !sel.videoUrl) {
                return { ...sel, videoUrl: prevSel.videoUrl, duracionAnim: prevSel.duracionAnim };
              }
              return sel;
            });
          } else {
            setCapturaSeleccionada(null);
          }
          setCapturaGuardada(null);
          setImgDim(null);
          setFiguraSeleccionada(null);
        }
        try {
          const vp = await idbLeerKV(VIDEO_PP_KEY);
          if (vp && vp.blob && vp.blob.size) {
            const url = URL.createObjectURL(vp.blob);
            videoGuardadoRef.current.ppal = url;
            setArchivo({ name: vp.nombre || 'video', size: vp.blob.size, blob: vp.blob });
            setVideoUrl(url);
            setProgreso(0);
          }
        } catch (_) {}
        try { await idbPonerKV(VIDEO_CORTES_KEY, null); } catch (_) {}
      } catch (_) {}
      try { sesionListaRef.current = true; } catch (_) {}
    })();
  }, []);

  const generarClipCorte = (fileUrl, inicio, dur) => new Promise((resolve, reject) => {    try {
      const v = document.createElement('video');
      v.muted = true;
      v.preload = 'auto';
      v.src = fileUrl;
      const limpiar = () => { try { v.pause(); } catch (_) {} v.removeAttribute('src'); try { v.load(); } catch (_) {} };
      v.onerror = () => { limpiar(); reject(new Error('No se pudo leer el vídeo')); };
      v.onloadedmetadata = () => {
        const fin = Math.max(0, inicio) + Math.max(1, dur);
        v.currentTime = Math.min(Math.max(0, inicio), Math.max(0, (v.duration || fin) - 0.2));
      };
      v.onseeked = () => {
        try {
          const stream = v.captureStream ? v.captureStream() : v.mozCaptureStream();
          if (!stream) throw new Error('El navegador no permite capturar este vídeo');
          let mr;
          try {
            mr = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp9', videoBitsPerSecond: 8000000 });
          } catch (_) {
            mr = new MediaRecorder(stream);
          }
          const partes = [];
          mr.ondataavailable = (ev) => { if (ev.data && ev.data.size) partes.push(ev.data); };
          const fin = Math.max(0, inicio) + Math.max(1, dur);
          let terminado = false;
          const terminar = () => {
            if (terminado) return;
            terminado = true;
            try { v.removeEventListener('timeupdate', vigilar); } catch (_) {}
            try { if (mr.state !== 'inactive') mr.stop(); } catch (_) {}
            try { v.pause(); } catch (_) {}
          };
          const vigilar = () => { if (v.currentTime >= fin || v.ended) terminar(); };
          mr.onstop = () => { limpiar(); resolve(new Blob(partes, { type: 'video/webm' })); };
          v.addEventListener('timeupdate', vigilar);
          mr.start(500);
          v.play().catch((err) => { terminar(); limpiar(); reject(err); });
          setTimeout(() => { if (!terminado) { terminar(); } }, (Math.max(1, dur) + 10) * 1000);
        } catch (err) {
          limpiar();
          reject(err);
        }
      };
    } catch (err) {
      reject(err);
    }
  });
  const [modoCorte, setModoCorte] = useState(false);
  const [modoCirculoClick, setModoCirculoClick] = useState(false);
  const [modoFlechaClick, setModoFlechaClick] = useState(false);
  const flechaOrigenRef = useRef(null);
  const [modoLineaClick, setModoLineaClick] = useState(false);
  const lineaOrigenRef = useRef(null);
  const [figuraClickPendiente, setFiguraClickPendiente] = useState(null);
  const elipsesSessionRef = useRef([]);
  const cancelarVideoRef = useRef(false);
  const videoRef = useRef(null);
  const videoRefCortes = useRef(null);
  const corteCargadoRef = useRef(null);
  const clipOrigenRef = useRef(null);
  const draggingRef = useRef(false);
  const clipRef = useRef(null);
  const clipTimerRef = useRef(null);
  const clipResumeRef = useRef(null);
  const clipMainRef = useRef(null);
  const clipOverlayRef = useRef(null);
  const clipOverlayFadeRef = useRef(false);
  const [clipOverlayUrl, setClipOverlayUrl] = useState(null);
  const prevTiempoRef = useRef(0);
  const marcaMovidaRef = useRef(false);
  const circuloAnimRef = useRef(null);
  const lineaAnimRef = useRef(null);
  const flechaAnimRef = useRef(null);
  const triAnimRef = useRef(null);
  const triAnimStartRef = useRef(0);
  const triAnimPausedAtRef = useRef(0);
  const triAnimElapsedRef = useRef(0);
  const triAnimIdRef = useRef(null);
  const circuitoAnimRef = useRef(null);
  useEffect(() => () => {
    if (clipTimerRef.current) clearTimeout(clipTimerRef.current);
  }, []);

  // Al poner la hoja Cortes en pantalla completa el video se quedaba con su
  // tamano natural y no llenaba la pantalla: el contenedor no tiene alto, asi que
  // el alto del video salia de su proporcion y sobraba sitio en los laterales.
  // Se resuelve con una regla :fullscreen, no tocando el estilo del elemento:
  // asi React puede repintar lo que quiera sin deixar el video pequeno.
  useEffect(() => {
    const estilo = document.createElement('style');
    estilo.textContent = [
      // El video se saca del flujo y se pega a la pantalla. Asi da igual lo
      // que haya alrededor: no queda hueco posible para una franja, ni al
      // espirar el alto entre los hijos del contenedor.
      '#cortes-video-wrap:fullscreen {',
      '  position:fixed !important;',
      '  inset:0 !important;',
      '  width:100vw !important;',
      '  height:100vh !important;',
      '  margin:0 !important;',
      '  padding:0 !important;',
      '  border:0 !important;',
      '  gap:0 !important;',
      '  background:#000000 !important;',
      '  overflow:hidden !important;',
      '}',
      '#cortes-video-wrap:fullscreen video {',
      '  position:absolute !important;',
      '  top:0 !important;',
      '  left:0 !important;',
      '  width:100vw !important;',
      '  height:100vh !important;',
      '  max-width:none !important;',
      '  max-height:none !important;',
      '  min-height:0 !important;',
      '  object-fit:cover !important;',
      '  border:0 !important;',
      '  border-radius:0 !important;',
      '}',
      // Los botones se quedan, pero flotando encima del video en vez de debajo.
      // Debajo ocuparian alto, el video perderia ese tanto y volveria la franja
      // negra; asi no ocupan sitio y no hay barra que colocar.
      '#cortes-video-wrap:fullscreen .barra-cortes {',
      '  position:absolute !important;',
      '  left:0 !important;',
      '  right:0 !important;',
      '  bottom:0 !important;',
      '  z-index:2 !important;',
      '  margin:0 !important;',
      '  padding:0.5rem 0.75rem !important;',
      '  background:rgba(2,6,23,0.55) !important;',
      '  border-radius:0 !important;',
      '  display:flex !important;',
      '}',
      // Mismo tratamiento para el preview de Montaje: el video ocupa toda la
      // pantalla y los botones FULL / -5 / +5 quedan flotando abajo.
      '#preview-video-wrap:fullscreen {',
      '  position:fixed !important;',
      '  inset:0 !important;',
      '  width:100vw !important;',
      '  height:100vh !important;',
      '  margin:0 !important;',
      '  padding:0 !important;',
      '  border:0 !important;',
      '  background:#000000 !important;',
      '  display:flex !important;',
      '  flex-direction:column !important;',
      '  justify-content:center !important;',
      '}',
      '#preview-video-wrap:fullscreen video {',
      '  width:100vw !important;',
      '  height:calc(100vh - 60px) !important;',
      '  max-width:none !important;',
      '  max-height:none !important;',
      '  border-radius:0 !important;',
      '  flex:1 1 auto !important;',
      '}',
      '#preview-video-wrap:fullscreen .barra-preview {',
      '  position:absolute !important;',
      '  left:0 !important;',
      '  right:0 !important;',
      '  bottom:0 !important;',
      '  z-index:2 !important;',
      '  margin:0 !important;',
      '  padding:0.5rem 0.75rem !important;',
      '  background:rgba(2,6,23,0.55) !important;',
      '  display:flex !important;',
      '  justify-content:center !important;',
      '  gap:2rem !important;',
      '}',
    ].join('\n');
    document.head.appendChild(estilo);
    return () => { try { document.head.removeChild(estilo); } catch (_) {} };
  }, []);

  const editorRef = useRef(null);
  useEffect(() => {
    const onFs = () => {
      setFotoCompleta(!!(editorRef.current && document.fullscreenElement === editorRef.current));
    };
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  useEffect(() => {
    setCapturaDuracion(null);
  }, [capturaGuardada]);

  useEffect(() => {
    if (!videoInicial) return;
    let cancelado = false;
    (async () => {
      const original = videoInicial instanceof File ? videoInicial : new File([videoInicial], 'corte.mp4', { type: 'video/mp4' });
      const file = await prepararVideoSinAudio(original);
      if (cancelado || !file) return;
      if (videoUrl) URL.revokeObjectURL(videoUrl);
      const url = URL.createObjectURL(file);
      setArchivo(file);
      setVideoUrl(url);
      setProgreso(0);
      setHoja('Cortes');
    })();
    return () => { cancelado = true; };
  }, [videoInicial]);
  const svgRef = useRef(null);
  const dragRef = useRef(null);
  const imagenInputRef = useRef(null);
const bdFileRef = useRef(null);
const bdVideoRef = useRef(null);
const bdVideoTargetRef = useRef(null);

  const previewRestauradaRef = useRef(false);
  const capsListasRef = useRef(false);
  const bdCargadoRef = useRef(false);
  const videoDataUrlCacheRef = useRef(new Map());
  // URLs de animaciones regeneradas al vuelo durante una descarga: evita
  // regenerar dos veces la misma captura (el estado 'capturas' del cierre
  // sigue siendo el antiguo mientras dura la descarga).
  const animsRegenRef = useRef(new Map());
  // Aviso de animaciones problemáticas que debe sobrevivir al final de la
  // descarga (onstop lo borra todo).
  const avisoPrepRef = useRef('');
  useEffect(() => {
    if (previewMontaje && !(previewMontaje.anims && previewMontaje.anims.length)) { try { localStorage.removeItem('preview_anim'); } catch (_) {} }
  }, [previewMontaje]);
  useEffect(() => {
    if (previewRestauradaRef.current) return;
    let meta = null;
    try { meta = JSON.parse(localStorage.getItem('preview_anim') || 'null'); } catch (_) {}
    if (!meta) return;
    if (!capsListasRef.current) return;
    const listaMeta = Array.isArray(meta.anims) && meta.anims.length
      ? meta.anims
      : (meta.capturaId != null ? [{ capturaId: meta.capturaId, en: meta.animEn, dur: meta.animDur }] : []);
    if (!listaMeta.length) return;
    const resueltas = [];
    for (const m of listaMeta) {
      if (m == null || m.capturaId == null) continue;
      const cap = (capturas || []).find(c => c && String(c.id) === String(m.capturaId) && c.videoUrl);
      if (cap) resueltas.push({ src: cap.videoUrl, en: m.en, dur: m.dur || cap.duracionAnim || 4, id: m.capturaId });
    }
    if (!resueltas.length) { try { localStorage.removeItem('preview_anim'); } catch (_) {} previewRestauradaRef.current = true; return; }
    resueltas.sort((a, b) => a.en - b.en);
    const esFallback = previewMontaje && !(previewMontaje.anims && previewMontaje.anims.length) && resueltas.some(a => previewMontaje.src === a.src);
    if (previewMontaje && !esFallback) { previewRestauradaRef.current = true; return; }
    const base = cortesVideoUrl || videoUrlCortes || videoUrl;
    if (!base) {
      if (!previewMontaje) {
        deseaPlayPreviewRef.current = false;
        setFasePreview('base');
        prevTPreviewRef.current = null;
        limpiarTimerAnim();
        animMostradasRef.current.clear(); animActualRef.current = null;
        setPreviewMontaje({ src: resueltas[0].src, inicio: 0, fin: Number.POSITIVE_INFINITY });
      }
      return;
    }
    deseaPlayPreviewRef.current = false;
    setFasePreview('base');
    prevTPreviewRef.current = null;
    limpiarTimerAnim();
    animMostradasRef.current.clear(); animActualRef.current = null;
    setPreviewMontaje({ src: base, inicio: meta.inicio, fin: meta.fin, anims: resueltas, concepto: meta.concepto || '' });
    previewRestauradaRef.current = true;
  }, [capturas, videoUrl, videoUrlCortes, previewMontaje]);

  useEffect(() => () => { if (animTimerRef.current) clearTimeout(animTimerRef.current); }, []);

  // La vista previa guarda su propia copia de animaciones: si las capturas
  // cambian (borrados, recargas) y la copia queda huérfana, se poda sola en
  // vez de seguir mostrando animaciones que ya no existen.
  useEffect(() => {
    try {
      setPreviewMontaje(prev => {
        if (!prev || !prev.anims || !prev.anims.length) return prev;
        const idsVivas = new Set((capturas || []).map(c => c && String(c.id)));
        const urlsVivas = new Set((capturas || []).map(c => c && c.videoUrl).filter(Boolean));
        const quedan = prev.anims.filter(a => idsVivas.has(String(a.id)) || (a.src && urlsVivas.has(a.src)));
        if (quedan.length === prev.anims.length) return prev;
        return { ...prev, anims: quedan };
      });
    } catch (_) {}
  }, [capturas]);

  useEffect(() => {
    if (hoja !== 'Montaje') {
      deseaPlayPreviewRef.current = false;
      limpiarTimerAnim();
      if (previewVideoRef.current) { try { previewVideoRef.current.pause(); } catch (_) {} }
    }
  }, [hoja]);

  useEffect(() => {
    cargarSesion().then(({ filasMontaje: fm, capturas: caps }) => {
      if (Array.isArray(fm) && fm.length > 0) setFilasMontaje(fm.map((f, idx) => f.numCorte != null ? f : { ...f, numCorte: (f.tipo === 'transicion' || f.tipo === 'imagen') ? null : (fm.slice(0, idx + 1).filter(x => x.tipo !== 'transicion' && x.tipo !== 'imagen').length) }));
      if (Array.isArray(caps) && caps.length > 0) {
        setCapturas(prev => {
          const map = new Map(prev.map(c => [c.id, c]));
          for (const c of caps) if (c && c.id != null) {
            const existing = map.get(c.id);
            map.set(c.id, existing ? { ...existing, ...c, videoUrl: c.videoUrl || existing.videoUrl } : c);
          }
          return [...map.values()];
        });
        for (const c of caps) {
          if (c && c.videoUrl && c.videoUrl.startsWith('blob:')) {
            videoBlobADataUrl(c.videoUrl).then(r => { if (r) videoDataUrlCacheRef.current.set(c.videoUrl, r); }).catch(() => {});
          }
        }
      }
      capsListasRef.current = true;
    }).catch(() => { try { capsListasRef.current = true; } catch (_) {} });
  }, []);

  useEffect(() => {
    // No guardar antes de terminar de cargar la sesión: el estado inicial
    // vacío se escribía encima de la sesión guardada si la carga (IndexedDB)
    // tardaba más de 1 s, y en la siguiente carga ya se leía vacío.
    if (!capsListasRef.current) return;
    const timer = setTimeout(() => guardarSesion(filasMontaje, capturas), 1000);
    return () => clearTimeout(timer);
  }, [filasMontaje, capturas]);

  const hojas = ['Base de datos', 'Cortes', 'Edición', 'Montaje'];

  const colores = ['#ef4444', '#3b82f6', '#22c55e', '#facc15', '#f97316', '#8b5cf6', '#ec4899', '#06b6d4', '#14b8a6', '#84cc16', '#d946ef', '#92400e', '#000000', '#ffffff'];

  const handleFile = async (e) => {
    const original = e.target.files[0] || null;
    const f = await prepararVideoSinAudio(original);
    if (original && !f) return;
    if (videoUrl) URL.revokeObjectURL(videoUrl);
    setArchivo(f);
    setVideoUrl(f ? URL.createObjectURL(f) : '');
    setProgreso(0);
    corteCargadoRef.current = null;
    clipOrigenRef.current = null;
    clipResumeRef.current = null;
    clipMainRef.current = null;
    if (clipTimerRef.current) { clearTimeout(clipTimerRef.current); clipTimerRef.current = null; }
    setClipActivo(null);
  };

  const formatoTiempo = (s) => {
    const total = Math.max(0, Math.floor(s || 0));
    return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
  };
  // Offset que se le aplico a un tiempo de VIDEO segun su parte (1ª o 2ª).
  const offsetDeVideo = (t) => {
    const n = Number(t);
    const { off1, off2, seg2 } = offsetCortes;
    if (off1 == null && off2 == null) return 0;
    const f1 = off1 != null ? off1 : (off2 != null ? off2 : 0);
    const f2 = off2 != null ? off2 : f1;
    const esSegunda = (seg2 != null && off2 != null) ? n >= (seg2 + f2) : false;
    return esSegunda ? f2 : f1;
  };
  // Pasa un tiempo de VIDEO a minuto de PARTIDO restando el offset de su parte
  // (1ª o 2ª). Si el archivo no traia offsets, lo deja igual.
  const aMinutoPartido = (t) => {
    const n = Number(t);
    if (!Number.isFinite(n)) return n;
    return Math.max(0, n - offsetDeVideo(n));
  };
  // Lleva el reproductor de cortes al minuto de partido de una nota.
  const seekMinutoNota = (minuto) => {
    const v = videoRefCortes.current || videoRef.current;
    if (!v || minuto == null || minuto === '') return;
    const secs = parsearTiempo(minuto);
    if (secs == null) return;
    const { off1, off2, seg2 } = offsetCortes || {};
    const hay = off1 != null || off2 != null;
    const f1 = off1 != null ? off1 : (off2 != null ? off2 : 0);
    const f2 = off2 != null ? off2 : f1;
    const off = hay ? ((seg2 != null && secs >= seg2) ? f2 : f1) : 0;
    const target = Math.max(0, secs + off);
    try {
      v.currentTime = target;
      const p = v.play();
      if (p && typeof p.catch === 'function') p.catch((e) => { try { console.warn('play error:', e); } catch (_) {} });
    } catch (e) { try { console.warn('play throw:', e); } catch (_) {} }
  };
  const ajustarMinutoNota = (nota, delta) => {
    if (!nota) return;
    const fmt = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
    const mueve = (t) => { const s = parsearTiempo(t); return s == null ? t : fmt(Math.max(0, s + delta)); };
    setNotasVoz((prev) => prev.map((n) => {
      if (!(n === nota || (n && nota && n.numero === nota.numero))) return n;
      return {
        ...n,
        minuto: mueve(n.minuto),
        ...(n.inicio != null ? { inicio: mueve(n.inicio) } : {}),
        ...(n.fin != null ? { fin: mueve(n.fin) } : {})
      };
    }));
  };
  const cambiarTextoNota = (nota, valor) => {
    if (!nota) return;
    setNotasVoz((prev) => prev.map((n) => (n === nota || (n && nota && n.numero === nota.numero) ? { ...n, texto: valor, nota: valor } : n)));
    // La fila de Montaje asociada guarda el texto en 'accion' y el rótulo en
    // 'concepto': el «NOTA n» se sustituye por el texto nuevo (si lo hay).
    setFilasMontaje((prev) => prev.map((f) => {
      if (!(f && f.tipo === 'nota' && f.notaNumero === nota.numero)) return f;
      const t = String(valor || '').trim();
      return { ...f, accion: valor, concepto: t || `NOTA ${f.notaNumero}` };
    }));
  };
  const parsearTiempo = (str) => {
    if (str == null || str === '') return null;
    // Acepta «ss», «mm:ss» y «h:mm:ss», aunque el texto traiga prefijos
    // (p. ej. «MIN 12:34») o un rango («12:34 - 13:20»): se toma el primer tiempo.
    const m = String(str).match(/(\d+(?::\d+){0,2})/);
    if (!m) return null;
    const partes = m[1].split(':').map(Number);
    if (partes.some(n => Number.isNaN(n))) return null;
    if (partes.length === 3) return partes[0] * 3600 + partes[1] * 60 + partes[2];
    if (partes.length === 2) return partes[0] * 60 + partes[1];
    return partes[0];
  };
  const minutosAMmss = (m) => {
    const s = Math.max(0, Math.floor(Number(m) * 60));
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  };
  const mmssAMinutos = (str) => {
    const s = String(str).trim();
    if (s === '') return null;
    const partes = s.split(':');
    if (partes.length !== 2) return null;
    const a = Number(partes[0]), b = Number(partes[1]);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    return a + b / 60;
  };

  const fijarDuracion = (v) => {
    const d = v ? v.duration : 0;
    if (Number.isFinite(d) && d > 0) { setDuracion(d); return; }
    if (!v) { setDuracion(0); return; }
    const onDur = () => {
      try {
        const dd = v.duration;
        if (Number.isFinite(dd) && dd > 0) setDuracion(dd);
        v.currentTime = 0;
      } catch (_) {}
      v.removeEventListener('durationchange', onDur);
    };
    v.addEventListener('durationchange', onDur);
    try { v.currentTime = Number.MAX_SAFE_INTEGER; } catch (_) { setDuracion(0); }
  };

  const periodo = 0;
  const tActual = videoRef.current ? videoRef.current.currentTime : 0;
  const inicioVentana = 0;
  const finVentana = duracion;
  const span = duracion || 1;
  const dec = 2;

  const totalDuracion = duracion + capturas.filter(c => c.videoUrl && c.insertarEn != null).reduce((sum, c) => sum + (c.duracion || 4), 0);

  const togglePlay = () => {
    if (clipActivo) {
      const c = clipRef.current;
      const v = videoRef.current;
      if (!c) { setClipActivo(null); return; }
      if (c.paused) { c.play().catch(() => {}); if (v) v.play().catch(() => {}); }
      else { c.pause(); if (v) v.pause(); }
      return;
    }
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) v.play(); else v.pause();
  };

  const buscarEnTimeline = (e) => {
    const video = videoRef.current;
    if (!video || !duracion) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    const t = x * duracion;
    if (modoCorte) {
      const existe = cortes.some(c => Math.abs(c - t) < 0.3);
      if (existe) return;
      setCortes(prev => [...prev, t].sort((a, b) => a - b));
      setAviso(`Corte en ${formatoTiempo(t)}`);
      return;
    }
    setClipActivo(null);
    if (clipTimerRef.current) { clearTimeout(clipTimerRef.current); clipTimerRef.current = null; }
    prevTiempoRef.current = t;
    video.currentTime = t;
    setProgreso(x);
  };

    const exportarVideo = async (nombre) => {
      const original = videoRef.current;
      if (!original || !duracion) return;
      setExportando(true);
      setProgresoExport(0);
      let orig = null;
      let clipEls = [];
      try {
      cancelarVideoRef.current = false;
      const w = original.videoWidth || 640;
      const h = original.videoHeight || 360;
      const clips = capturas.filter(c => c.videoUrl && c.insertarEn != null).sort((a, b) => a.insertarEn - b.insertarEn);

      const tempImgDim = { w, h };

      const capturasConFiguras = capturas.filter(c => c.figuras && c.figuras.length > 0 && c.tiempo != null && !c.videoUrl);

      const figureImgs = [];
      for (const cap of capturasConFiguras) {
        const parts = cap.figuras.map(f => svgFigura(f, tempImgDim)).filter(Boolean);
        if (parts.length === 0) continue;
        const svgStr = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${parts.join('')}</svg>`;
        const blob = new Blob([svgStr], { type: 'image/svg+xml' });
        const url = URL.createObjectURL(blob);
        const img = await new Promise((resolve) => {
          const i = new Image();
          i.onload = () => { URL.revokeObjectURL(url); resolve(i); };
          i.onerror = () => { URL.revokeObjectURL(url); resolve(null); };
          i.src = url;
        });
        if (img) figureImgs.push({ time: cap.tiempo, img, duration: 3 });
      }

      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      canvas.style.cssText = 'position:fixed;bottom:0;right:0;width:1px;height:1px;opacity:0.01;z-index:99999;';
      document.body.appendChild(canvas);
      const ctx = canvas.getContext('2d');
      const stream = canvas.captureStream(30);
      const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9') ? 'video/webm;codecs=vp9' : 'video/webm';
      const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 3500000 });
      const chunks = [];
      rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };

      orig = document.createElement('video');
      orig.muted = true;
      orig.playsInline = true;
      orig.preload = 'auto';
      orig.src = videoUrl;

      await new Promise((res, rej) => { orig.onloadedmetadata = res; orig.onerror = rej; });

      orig.style.position = 'fixed';
      orig.style.opacity = '0.01';
      orig.style.pointerEvents = 'none';
      orig.style.width = '1px';
      orig.style.height = '1px';
      orig.style.left = '0px';
      orig.style.top = '0px';
      document.body.appendChild(orig);

      clipEls = clips.map(c => {
        const v = document.createElement('video');
        v.muted = true;
        v.playsInline = true;
        v.preload = 'auto';
        v.src = c.videoUrl;
        v.style.position = 'fixed';
        v.style.opacity = '0.01';
        v.style.pointerEvents = 'none';
        v.style.width = '1px';
        v.style.height = '1px';
        v.style.left = '0px';
        v.style.top = '0px';
        document.body.appendChild(v);
        return { c, v };
      });
      await Promise.all(clipEls.map(({ v }) => new Promise((res) => { v.onloadedmetadata = res; v.onerror = res; })));

      let activeClip = null;
      let clipIdx = 0;
      let raf = 0;
      let terminado = false;

      const drawFrame = () => {
        try { ctx.drawImage(orig, 0, 0, w, h); } catch (e) { /* noop */ }
        const t = orig.currentTime;
        for (const fi of figureImgs) {
          if (t >= fi.time && t <= fi.time + fi.duration) {
            try { ctx.drawImage(fi.img, 0, 0, w, h); } catch (e) { /* noop */ }
          }
        }
        if (activeClip && activeClip.readyState >= 2) {
          try { ctx.drawImage(activeClip, 0, 0, w, h); } catch (e) { /* noop */ }
        }
      };

      const marcarCortesExportados = () => {
        const marcar = (lista) => {
          setCortesEditados(prev => {
            const copia = { ...prev };
            lista.forEach(t => {
              if (t == null) return;
              let mejor = null, mejorD = Infinity;
              cortes.forEach(ct => { const d = Math.abs(ct - t); if (d < mejorD) { mejorD = d; mejor = ct; } });
              if (mejor != null && mejorD <= 2) copia[String(mejor)] = true;
            });
            return copia;
          });
        };
        marcar((clips || []).map(cl => cl.tiempo));
        if (corteCargadoRef.current != null) marcar([corteCargadoRef.current]);
      };
      const terminar = async (error, cancelado = false) => {
        if (terminado) return;
        terminado = true;
        cancelarVideoRef.current = false;
        cancelAnimationFrame(raf);
        try { rec.stop(); } catch (e) { /* noop */ }
        try { document.body.removeChild(orig); } catch (e) { /* noop */ }
        try { document.body.removeChild(canvas); } catch (e) { /* noop */ }
        clipEls.forEach(({ v }) => { try { document.body.removeChild(v); } catch (e) { /* noop */ } });
        setExportando(false);
        if (cancelado) { setAviso('Exportación cancelada'); return; }
        if (error) { setAviso('Error al exportar el video'); return; }
        await new Promise(res => { rec.onstop = res; });
        const blob = new Blob(chunks, { type: mime });
        if (nombre) {
          const baseName = (String(nombre).replace(/\.[^.]+$/, '') || 'video');
          try {
            const ffmpeg = await loadFFmpeg();
            await ffmpeg.writeFile('input_export.webm', new Uint8Array(await blob.arrayBuffer()));
            await ffmpeg.exec(['-i', 'input_export.webm', '-c:v', 'libx264', '-preset', 'fast', '-g', '30', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-an', 'output_export.mp4']);
            const out = await ffmpeg.readFile('output_export.mp4');
            const mp4Blob = new Blob([out], { type: 'video/mp4' });
            const enlace = document.createElement('a');
            enlace.href = URL.createObjectURL(mp4Blob);
            enlace.download = baseName + '.mp4';
            document.body.appendChild(enlace);
            enlace.click();
            document.body.removeChild(enlace);
            setTimeout(() => URL.revokeObjectURL(enlace.href), 2000);
            setAviso('Vídeo generado y descargado');
            marcarCortesExportados();
          } catch (e) {
            const enlace = document.createElement('a');
            enlace.href = URL.createObjectURL(blob);
            enlace.download = baseName + '.webm';
            document.body.appendChild(enlace);
            enlace.click();
            document.body.removeChild(enlace);
            setTimeout(() => URL.revokeObjectURL(enlace.href), 2000);
            marcarCortesExportados();
          }
          return;
        }
        try {
          const resp = await fetch('/export-video', {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: blob
          });
          const data = await resp.json();
          if (data.ok) {
            setAviso(`Video exportado a C:\\Users\\uSer\\Videos\\${data.name}`);
            setAbrirCarpetaAlOK(true);
          } else {
            setAviso(`Error al exportar: ${data.error || 'desconocido'}`);
          }
        } catch (e) {
          setAviso('Error al exportar: ' + String(e));
        }
      };

      const loop = () => {
        if (cancelarVideoRef.current) { terminar(false, true); return; }
        if (!activeClip && clipIdx < clipEls.length && orig.currentTime >= clipEls[clipIdx].c.insertarEn) {
          orig.pause();
          activeClip = clipEls[clipIdx].v;
          activeClip.currentTime = 0;
          activeClip.play().catch(() => {});
        }
        if (activeClip) {
          const cl = clipEls[clipIdx].c;
          if (activeClip.ended || activeClip.currentTime >= (cl.duracion || 4)) {
            activeClip.pause();
            activeClip = null;
            clipIdx++;
            orig.play().catch(() => {});
          }
        }
        drawFrame();
        if (duracion > 0) setProgresoExport(Math.min(99, Math.round((orig.currentTime / duracion) * 100)));
        if (!terminado) raf = requestAnimationFrame(loop);
      };

      orig.addEventListener('ended', () => terminar(false));
      orig.addEventListener('error', () => terminar(true));

      rec.start(250);
      loop();
      const motivoPlay = await playConTope(orig, 8000);
      if (motivoPlay) throw new Error('No se pudo reproducir: ' + motivoPlay);
    } catch (e) {
      console.error('Export error:', e);
      setExportando(false);
      try { if (orig) document.body.removeChild(orig); } catch (err) { /* noop */ }
      try { if (canvas && canvas.parentNode) document.body.removeChild(canvas); } catch (err) { /* noop */ }
      if (typeof clipEls !== 'undefined') clipEls.forEach(({ v }) => { try { document.body.removeChild(v); } catch (err) { /* noop */ } });
      setAviso('Error al exportar el video: ' + (e.message || String(e)));
    }
  };

  const generarVideoParaMontaje = async () => {
    const original = videoRef.current;
    if (!original || !duracion) return null;
    setExportando(true);
    setProgresoExport(0);
    let orig = null;
    let clipEls = [];
    try {
      cancelarVideoRef.current = false;
      const w = original.videoWidth || 640;
      const h = original.videoHeight || 360;
      const clips = capturas.filter(c => c.videoUrl && c.insertarEn != null).sort((a, b) => a.insertarEn - b.insertarEn);
      const tempImgDim = { w, h };
      const capturasConFiguras = capturas.filter(c => c.figuras && c.figuras.length > 0 && c.tiempo != null && !c.videoUrl);
      const figureImgs = [];
      for (const cap of capturasConFiguras) {
        const parts = cap.figuras.map(f => svgFigura(f, tempImgDim)).filter(Boolean);
        if (parts.length === 0) continue;
        const svgStr = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${parts.join('')}</svg>`;
        const blob = new Blob([svgStr], { type: 'image/svg+xml' });
        const url = URL.createObjectURL(blob);
        const img = await new Promise((resolve) => {
          const i = new Image();
          i.onload = () => { URL.revokeObjectURL(url); resolve(i); };
          i.onerror = () => { URL.revokeObjectURL(url); resolve(null); };
          i.src = url;
        });
        if (img) figureImgs.push({ time: cap.tiempo, img, duration: 3 });
      }
      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      canvas.style.cssText = 'position:fixed;bottom:0;right:0;width:1px;height:1px;opacity:0.01;z-index:99999;';
      document.body.appendChild(canvas);
      const ctx = canvas.getContext('2d');
      const stream = canvas.captureStream(30);
      const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9') ? 'video/webm;codecs=vp9' : 'video/webm';
      const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 3500000 });
      const chunks = [];
      rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
      orig = document.createElement('video');
      orig.muted = true; orig.playsInline = true; orig.preload = 'auto'; orig.src = videoUrl;
      await new Promise((res, rej) => { orig.onloadedmetadata = res; orig.onerror = rej; });
      orig.style.position = 'fixed'; orig.style.opacity = '0.01'; orig.style.pointerEvents = 'none';
      orig.style.width = '1px'; orig.style.height = '1px'; orig.style.left = '0px'; orig.style.top = '0px';
      document.body.appendChild(orig);
      clipEls = clips.map(c => {
        const v = document.createElement('video');
        v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = c.videoUrl;
        v.style.position = 'fixed'; v.style.opacity = '0.01'; v.style.pointerEvents = 'none';
        v.style.width = '1px'; v.style.height = '1px'; v.style.left = '0px'; v.style.top = '0px';
        document.body.appendChild(v);
        return { c, v };
      });
      await Promise.all(clipEls.map(({ v }) => new Promise((res) => { v.onloadedmetadata = res; v.onerror = res; })));
      let activeClip = null; let clipIdx = 0; let raf = 0; let terminado = false;
      const drawFrame = () => {
        try { ctx.drawImage(orig, 0, 0, w, h); } catch (e) { /* noop */ }
        const t = orig.currentTime;
        for (const fi of figureImgs) {
          if (t >= fi.time && t <= fi.time + fi.duration) {
            try { ctx.drawImage(fi.img, 0, 0, w, h); } catch (e) { /* noop */ }
          }
        }
        if (activeClip && activeClip.readyState >= 2) {
          try { ctx.drawImage(activeClip, 0, 0, w, h); } catch (e) { /* noop */ }
        }
      };
      const resultado = await new Promise((resolve) => {
        const terminar = async (error) => {
          if (terminado) return;
          terminado = true;
          cancelAnimationFrame(raf);
          try { rec.stop(); } catch (e) { /* noop */ }
          try { document.body.removeChild(orig); } catch (e) { /* noop */ }
          try { document.body.removeChild(canvas); } catch (e) { /* noop */ }
          clipEls.forEach(({ v }) => { try { document.body.removeChild(v); } catch (e) { /* noop */ } });
          setExportando(false);
          if (error) { resolve(null); return; }
          await new Promise(res => { rec.onstop = res; });
          const blob = new Blob(chunks, { type: mime });
          resolve(URL.createObjectURL(blob));
        };
        const loop = () => {
          if (cancelarVideoRef.current) { terminar(true); return; }
          if (!activeClip && clipIdx < clipEls.length && orig.currentTime >= clipEls[clipIdx].c.insertarEn) {
            orig.pause();
            activeClip = clipEls[clipIdx].v;
            activeClip.currentTime = 0;
            activeClip.play().catch(() => {});
          }
          if (activeClip) {
            const cl = clipEls[clipIdx].c;
            if (activeClip.ended || activeClip.currentTime >= (cl.duracion || 4)) {
              activeClip.pause(); activeClip = null; clipIdx++;
              orig.play().catch(() => {});
            }
          }
          drawFrame();
          if (duracion > 0) setProgresoExport(Math.min(99, Math.round((orig.currentTime / duracion) * 100)));
          if (!terminado) raf = requestAnimationFrame(loop);
        };
        orig.addEventListener('ended', () => terminar(false));
        orig.addEventListener('error', () => terminar(true));
        rec.start(250);
        loop();
        orig.play().catch(() => {});
      });
      return resultado;
    } catch (e) {
      console.error('Error al generar video para montaje', e);
      setExportando(false);
      try { if (orig) document.body.removeChild(orig); } catch (err) { /* noop */ }
      try { if (canvas && canvas.parentNode) document.body.removeChild(canvas); } catch (err) { /* noop */ }
      if (typeof clipEls !== 'undefined') clipEls.forEach(({ v }) => { try { document.body.removeChild(v); } catch (err) { /* noop */ } });
      return null;
    }
  };

  const capsEditadasDeLinea = (fila) => (capturas || []).filter(c => c && c.dataUrl && c.tiempo != null && fila.inicio != null && fila.fin != null && c.tiempo >= fila.inicio && c.tiempo <= fila.fin);

  const cargarVideoEnCortes = (url, nombre, blob) => {
    if (!url) return;
    setVideoUrlCortes(url);
    setArchivoCortes(blob && blob.size
      ? { name: nombre || 'video', size: blob.size, blob }
      : { name: nombre || 'video' });
    setCortesVideoUrl(url);
    setCortesArchivo(blob && blob.size
      ? { name: nombre || 'video', size: blob.size, blob }
      : { name: nombre || 'video' });
  };

  const selectorCargar = () => (   <select
      value=""
      title="Cargar archivo .json"
      onChange={(e) => {
        const val = e.target.value;
        e.target.value = '';
        if (!val) return;
        if (val === '__file__') { bdFileRef.current?.click(); return; }
      }}
      style={{ background: '#0f172a', border: '1px solid #334155', borderRadius: '6px', padding: '0.4rem 0.5rem', color: '#e2e8f0', fontSize: '0.75rem', fontFamily: 'Inter, sans-serif', outline: 'none', cursor: 'pointer', maxWidth: '130px' }}
    >
      <option value="">Cargar…</option>
      <option value="__file__">📁 *.json…</option>
    </select>
  );

  const selectorVideoPin = (kind, id) => (
    <select
      value=""
      title="Elegir vídeo para la celda"
      onChange={(e) => {
        const val = e.target.value;
        e.target.value = '';
        if (!val) return;
        if (val === '__file__') { bdVideoTargetRef.current = { kind, id }; bdVideoRef.current?.click(); return; }
        if (kind === 'bd') {
          const vv = videosBD.find(x => x.videoUrl === val);
          // Nombre, URL y blob siempre del mismo vídeo: si la celda apunta a
          // la URL de otro registro y se conserva el nombre viejo, la fuente
          // que se sube al servidor lleva bytes de uno y nombre de otro.
          setVideosBD(prev => prev.map(x => x.id === id ? { ...x, videoUrl: val, key: null, nombre: (vv && vv.nombre) || x.nombre, blob: (vv && vv.blob) || null } : x));
          cargarVideoEnCortes(val, (vv && vv.nombre) || 'video', vv && vv.blob);
        } else {
          setCapturas(prev => prev.map(c => c && c.id === id ? { ...c, videoUrl: val } : c));
          const cc = (capturas || []).find(x => x && x.videoUrl === val);
          cargarVideoEnCortes(val, cc ? `Animación ${formatoTiempo(cc.tiempo ?? 0)}` : 'video');
        }
      }}
      style={{ background: '#0f172a', border: '1px solid #334155', borderRadius: '6px', padding: '0.25rem 0.4rem', color: '#e2e8f0', fontSize: '0.7rem', fontFamily: 'Inter, sans-serif', outline: 'none', cursor: 'pointer', maxWidth: '110px' }}
    >
      <option value="">Vídeo…</option>
      {videosBD.length > 0 && (
        <optgroup label="Vídeos PC">
          {videosBD.map(x => <option key={'pbd_' + x.id} value={x.videoUrl}>{x.nombre || 'video'}</option>)}
        </optgroup>
      )}
    </select>
  );

  // Borrar una captura del todo. Quitar solo la foto dejaba un fantasma
  // invisible (con vídeo y tiempo pero sin imagen) que se seguía viendo en
  // la vista previa y en la descarga sin aparecer en ninguna hoja.
  const eliminarCaptura = (idBor) => {
    const victima = (capturas || []).find(x => x && x.id === idBor);
    const urlBor = victima ? victima.videoUrl : null;
    const tBor = victima ? victima.tiempo : null;
    setCapturas(prev => prev.filter(x => x.id !== idBor));
    try {
      setPreviewMontaje(prev => {
        if (!prev) return prev;
        if (prev.src === urlBor) return null;
        if (!prev.anims || !prev.anims.length) return prev;
        const quedan = prev.anims.filter(a => String(a.id ?? a.src) !== String(idBor) && a.src !== urlBor);
        return quedan.length === prev.anims.length ? prev : { ...prev, anims: quedan };
      });
    } catch (_) {}
    try {
      animMostradasRef.current.delete(String(idBor));
      if (urlBor) animMostradasRef.current.delete(String(urlBor));
      if (animActualRef.current && (String(animActualRef.current.id ?? animActualRef.current.src) === String(idBor) || animActualRef.current.src === urlBor)) {
        animActualRef.current = null;
        limpiarTimerAnim();
        setFasePreview('base');
      }
    } catch (_) {}
    try { animsRegenRef.current.delete(idBor); } catch (_) {}
    try {
      const meta = JSON.parse(localStorage.getItem('preview_anim') || 'null');
      if (meta && Array.isArray(meta.anims)) {
        const rest = meta.anims.filter(m => String(m.capturaId) !== String(idBor));
        if (rest.length !== meta.anims.length) {
          if (rest.length) localStorage.setItem('preview_anim', JSON.stringify({ ...meta, anims: rest }));
          else localStorage.removeItem('preview_anim');
        }
      }
    } catch (_) {}
    try {
      if (urlBor && urlBor.startsWith('blob:')) {
        const enUso = (filasMontaje || []).some(f => f && (f.videoUrl === urlBor || f.imagenUrl === urlBor));
        if (!enUso) URL.revokeObjectURL(urlBor);
      }
    } catch (_) {}
    try {
      if (tBor != null) {
        const quedan = (capturas || []).filter(x => x && x.id !== idBor && x.tiempo === tBor).length;
        if (quedan > 0) setAviso(`Quedan ${quedan} animaciones con el mismo tiempo: bórralas también si no deben salir en los cortes.`);
      }
    } catch (_) {}
  };

  const abrirPreviewLinea = (fila, tIr, autoPlay = true) => {    const src = cortesVideoUrl || videoUrlCortes || videoUrl;
    if (!src) { setAviso('Carga primero un vídeo para previsualizar el fragmento'); return; }
    const anims = (capturas || [])
      .filter(c => c && c.videoUrl && c.tiempo != null && fila.inicio != null && fila.fin != null && c.tiempo >= fila.inicio && c.tiempo <= fila.fin)
      .map(c => ({ src: c.videoUrl, en: c.tiempo, dur: c.duracionAnim || 4, id: c.id }))
      .sort((a, b) => a.en - b.en);
    prevTPreviewRef.current = null;
    limpiarTimerAnim();
    animMostradasRef.current.clear(); animActualRef.current = null;
    deseaPlayPreviewRef.current = autoPlay;
    retomarEnRef.current = tIr != null ? tIr : undefined;
    setFasePreview('base');
    setPreviewMontaje({ src, inicio: fila.inicio, fin: fila.fin, concepto: fila.concepto || '', anims });
    const destino = tIr ?? fila.inicio;
    requestAnimationFrame(() => { const v = previewVideoRef.current; if (v) { try { v.currentTime = Math.max(0, destino); if (autoPlay) v.play().catch(() => {}); } catch (_) {} } });
  };
  // Carga un corte en el reproductor de Montaje, parando la reproduccion anterior.
  // autoPlay indica si debe reproducirse tras cargar (false = solo cargar/seek).
  const reproducirFilaMontaje = (fila, autoPlay = true) => {
    prevTPreviewRef.current = null;
    limpiarTimerAnim();
    animMostradasRef.current.clear(); animActualRef.current = null;
    if (fila.videoUrl) {
      deseaPlayPreviewRef.current = autoPlay;
      setFasePreview('base');
      setPreviewMontaje({ src: fila.videoUrl, inicio: 0, fin: Number.POSITIVE_INFINITY, concepto: fila.concepto || '', anims: [] });
      requestAnimationFrame(() => { const v = previewVideoRef.current; if (v) { try { v.currentTime = 0; if (autoPlay) v.play().catch(() => {}); } catch (_) {} } });
      return;
    }
    const src = cortesVideoUrl || videoUrlCortes || videoUrl;
    if (!src) { setAviso('Carga primero un vídeo para previsualizar el fragmento'); return; }
    abrirPreviewLinea(fila, autoPlay ? undefined : fila.fin, autoPlay);
  };

  const mimeDescarga = () => {
    try {
      if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported('video/mp4')) return { mime: 'video/mp4', ext: 'mp4' };
    } catch (_) {}
    let fb = 'video/webm';
    try { if (MediaRecorder.isTypeSupported('video/webm;codecs=vp9')) fb = 'video/webm;codecs=vp9'; } catch (_) {}
    return { mime: fb, ext: 'webm' };
  };

  const fetchConTimeout = async (url, options, ms = 45000) => {
    const ctl = new AbortController();
    const to = setTimeout(() => { try { ctl.abort(); } catch (_) {} }, ms);
    try {
      return await fetch(url, { ...options, signal: ctl.signal });
    } catch (_) {
      return null;
    } finally {
      clearTimeout(to);
    }
  };

  // El recorte con FFmpeg solo existe en local (server.js en el 3001). En
  // produccion localhost no responde, asi que cada descarga esperaba los 10s
  // de margen enteras para nada. Se sondea una vez y se cachea el resultado; si
  // falla se reintenta cada minuto por si el servidor se levanta mas tarde.
  // Cualquier respuesta HTTP (aunque sea un 404) demuestra que hay algo
  // escuchando en el puerto.
  const trimOkRef = useRef(null);
  const trimTsRef = useRef(0);
  const trimDisponible = async () => {
    if (trimOkRef.current === true) return true;
    if (trimOkRef.current === false && Date.now() - trimTsRef.current < 60000) return false;
    trimTsRef.current = Date.now();
    try {
      const r = await fetchConTimeout('http://localhost:3001/api/trim-webm', { method: 'GET' }, 1500);
      trimOkRef.current = r !== null;
    } catch (_) {
      trimOkRef.current = false;
    }
    return trimOkRef.current === true;
  };

  // Construye la lista de segmentos del montage (cortes, animaciones,
  // imagenes y transiciones). Extrayenda a proposito: la logica de transiciones
  // es la parte con mas casos raros de la app y no conviene duplicarla.
  // Deja un vídeo de animación con frames en memoria antes de grabarlo:
  // si entra en frío, los primeros frames tardan y la animación sale a
  // tirones. Devuelve true si tiene frames (readyState >= 2).
  // Arrancar un vídeo con tope: play() a veces no se cumple ni falla nunca
  // (decodificador saturado, origen atascado) y el await eterno dejaba la
  // descarga pillada para siempre. Devuelve '' si arranca o el motivo si no.
  const playConTope = async (elx, ms = 8000) => {
    try {
      if (!elx || elx.tagName === 'IMG') return '';
      let p = null;
      try { p = elx.play(); } catch (e) { return (e && e.name) || 'error'; }
      if (!p || typeof p.then !== 'function') return '';
      let to = null;
      const fin = await Promise.race([
        p.then(() => 'ok', (e) => (e && e.name) || 'Rechazado'),
        new Promise((res) => { to = setTimeout(() => res('Timeout'), ms); }),
      ]);
      try { clearTimeout(to); } catch (_) {}
      return fin === 'ok' ? '' : fin;
    } catch (e) {
      return (e && e.message) || 'error';
    }
  };

  // Grabación MP4 por WebCodecs (mediabunny) con claves densas, escribiendo
  // a disco según se graba. Solo para la vía de disco: así el archivo sale
  // con clave cada 1,2 s (como el servidor) y se deja avanzar sin pixelarse,
  // sin cargar el vídeo entero en memoria. Lanza si no se puede.
  const iniciarGrabacionWC = async (canvas, w, h, bps, destino, onBytes) => {
    const mb = await import('mediabunny');
    const stream = destino && destino.stream;
    if (!stream) throw new Error('sin stream de disco');
    const output = new mb.Output({
      format: new mb.Mp4OutputFormat(),
      target: new mb.StreamTarget(stream),
    });
    try {
      output.target.on('write', ({ start, end }) => {
        try { if (onBytes && end > 0) onBytes(end); } catch (_) {}
      });
    } catch (_) {}
    const fuente = new mb.CanvasSource(canvas, {
      codec: 'avc',
      quality: new mb.Quality({ bitrate: bps, bitrateMode: 'constant' }),
      latencyMode: 'realtime',
      keyFrameInterval: 1.2,
    });
    output.addVideoTrack(fuente, { frameRate: 25 });
    await output.start();
    return { output, fuente, t0: performance.now(), proxClave: 0, fallos: 0 };
  };

  // Mete el fotograma actual del canvas en el codificador. Clave cada 1,2 s
  // por reloj (no por contador: si se saltan ticks por presión, la cadencia
  // se mantiene). Se espera (backpressure) para acotar la memoria.
  const alimentarWC = async (g) => {
    const ts = (performance.now() - g.t0) / 1000;
    if (!(ts >= 0)) return;
    const esClave = ts >= g.proxClave;
    if (esClave) g.proxClave = ts + 1.2;
    await g.fuente.add(ts, 1 / 25, esClave ? { keyFrame: true } : undefined);
  };

  const calentarAnim = async (av) => {
    let playErr = '';
    const esperar = async (ms) => {
      const t0 = performance.now();
      while (performance.now() - t0 < ms && av.readyState < 2) {
        await new Promise(r => setTimeout(r, 50));
      }
    };
    try {
      playErr = await playConTope(av, 8000);
      // Si ya da frames no se espera: la espera fija de 3 s por animación
      // (sana o no) sumaba minutos en montajes con varias animaciones.
      if (av.readyState < 2) {
        await esperar(3000);
        if (av.readyState < 2) {
          // Primer arranque atascado: recarga completa y reintenta.
          try { av.load(); } catch (_) {}
          try { await playConTope(av, 8000); } catch (_) {}
          await esperar(2000);
        }
      }
      // Veredicto ANTES de pausar/rebobinar: el seek a 0 baja readyState a 1
      // mientras dura y daba un falso negativo (vídeo sano → sin frames).
      const ok = av.readyState >= 2;
      const rs = av.readyState;
      let buf = 0;
      try { buf = av.buffered.length ? av.buffered.end(0) : 0; } catch (_) {}
      try { av.pause(); } catch (_) {}
      try { av.currentTime = 0; } catch (_) {}
      return { ok, playErr, buf, rs };
    } catch (e) {
      return { ok: false, playErr: 'throw:' + ((e && e.message) || ''), buf: 0, rs: -1 };
    }
  };

  // Reconstruye el vídeo de una animación a partir de su dibujo guardado.
  // Para cuando el blob original está roto (pasa tras recargar si el
  // IndexedDB guardó la URL cuando ya estaba revocada).
  const regenerarAnimCaliente = async (c) => {
    const fondo = c.baseDataUrl || c.dataUrl;
    const im = await new Promise((res, rej) => {
      const x = new Image();
      x.onload = () => res(x);
      x.onerror = rej;
      x.src = fondo;
      setTimeout(() => { try { rej(new Error('timeout fondo')); } catch (_) {} }, 15000);
    });
    const w = im.naturalWidth || 1280;
    const h = im.naturalHeight || 720;
    const figs = normalizarFiguras(c.figuras || []);
    const figurasFn = (t) => {
      const p = Math.min(1, Math.max(0, (t - 200) / 3600));
      const e = 1 - Math.pow(1 - p, 3);
      return figs.map(f => ({ ...f, crecimiento: e })).map(f => svgFigura(f, { w, h })).join('');
    };
    return await generarVideo(figurasFn, fondo, w, h, null);
  };

  const prepararSegmentos = async (o) => {
    const { validas, mkVid, mkImg, els, base, baseSrc, capturas } = o;
    const segs = [];
    const animsFallidas = [];
    const animsAvisos = [];
    const rangos = [];
    let totalDur = 0;
    let filaPrep = 0;
    const nFilasPrep = (validas || []).length;
    for (const linea of validas) {
      filaPrep++;
      // La preparación es secuencial y sin barra de progreso: en montajes de
      // varias filas son minutos al 0% con el botón pillado y parece colgada.
      // Se avisa del avance para saber que trabaja y dónde se atasca.
      try { if (nFilasPrep > 3 && (filaPrep === 1 || filaPrep % 2 === 0 || filaPrep === nFilasPrep)) { setAviso(`Preparando segmentos (${filaPrep}/${nFilasPrep})…`); diagFase(`Preparando segmentos (${filaPrep}/${nFilasPrep})`); } } catch (_) {}
      rangos.push([segs.length, segs.length]);
      if (linea.tipo === 'transicion') continue;
      const nombre = linea.concepto || '';
      if (linea.tipo === 'imagen' && linea.imagenUrl) {
        const im = await mkImg(linea.imagenUrl);
        segs.push({ el: im, tipo: 'imagen', desde: 0, hasta: 4, nombre });
        totalDur += 4;
      } else if (linea.videoUrl) {
        const v = await mkVid(linea.videoUrl);
        let d = 5;
        try { if (v.duration && Number.isFinite(v.duration)) d = v.duration; } catch (_) {}
        segs.push({ el: v, src: linea.videoUrl, desde: 0, hasta: d, nombre });
        totalDur += d;
      } else if (linea.inicio != null && linea.fin != null && base) {
        const ini = Math.max(0, linea.inicio);
        const fin = Math.max(ini + 0.5, linea.fin);
        const anims = (capturas || [])
          .filter(c => c && c.videoUrl && c.tiempo != null && c.tiempo >= ini && c.tiempo <= fin)
          .map(c => ({ src: c.videoUrl, en: c.tiempo, dur: c.duracionAnim || 4, img: c.baseDataUrl || c.dataUrl || null, cap: c }))
          .sort((a, b) => a.en - b.en);
        let cursor = ini;
        for (const a of anims) {
          // Bordes incluidos: el filtro ya es >=/<= y los trozos de base de
          // longitud cero los elimina segsOk. Así no se pierde la animación
          // dibujada justo al inicio/fin del corte ni dos en el mismo punto.
          if (!(a.en >= cursor && a.en <= fin)) continue;
          // Este tramo va justo antes de una animacion, asi que no puede acabar por
          // reloj: si el base se queda corto, al entrar la animacion el fotograma
          // congelado (que es el de a.en) no encaja con el ultimo cuadro que se
          // vio en directo y se ve un tiron. Aqui manda el origen: se marca
          // 'esperarBase' y el bucle espera a que el base llegue a a.en.
          segs.push({ el: base, src: baseSrc, desde: cursor, hasta: a.en, nombre, esperarBase: true });
          totalDur += a.en - cursor;
          // URL regenerada en esta sesión (el estado 'capturas' del cierre
          // puede seguir apuntando al blob roto mientras dura la descarga).
          try {
            if (a.cap && a.cap.id != null && animsRegenRef.current.has(a.cap.id)) a.src = animsRegenRef.current.get(a.cap.id);
          } catch (_) {}
          let av = await mkVid(a.src);
          let avOk = true;
          let motivoFallo = '';
          let detalle = '';
          try { avOk = !av.error && av.readyState > 0; } catch (_) { avOk = false; }
          if (!avOk) motivoFallo = 'el archivo no se puede leer';
          if (avOk) {
            const r = await calentarAnim(av);
            avOk = r.ok;
            if (!avOk) { motivoFallo = 'no da frames'; detalle = `play=${r.playErr || 'ok'}, rs=${r.rs}, buf=${r.buf.toFixed(2)}`; }
          }
          if (!avOk) {
            const cap = a.cap;
            const tieneDibujo = cap && Array.isArray(cap.figuras) && cap.figuras.length > 0;
            const tieneFondo = cap && (cap.baseDataUrl || cap.dataUrl);
            if (!tieneDibujo || !tieneFondo) {
              motivoFallo = 'falta el dibujo o la imagen base para regenerarlo';
            } else {
              try {
                const gv = await regenerarAnimCaliente(cap);
                if (gv && gv.url) {
                  a.src = gv.url;
                  a.dur = gv.duracion || a.dur;
                  try { if (cap.id != null) animsRegenRef.current.set(cap.id, gv.url); } catch (_) {}
                  try { setCapturas(prev => prev.map(x => x && x.id === cap.id ? { ...x, videoUrl: gv.url, duracionAnim: gv.duracion || 4 } : x)); } catch (_) {}
                  av = await mkVid(gv.url);
                  avOk = !av.error && av.readyState > 0;
                  let r2 = { ok: avOk, playErr: '', buf: 0, rs: av.readyState };
                  if (avOk) r2 = await calentarAnim(av);
                  avOk = r2.ok;
                  if (!avOk) {
                    let sz = -1;
                    try { sz = (await (await fetch(gv.url)).blob()).size; } catch (_) {}
                    const codErr = av.error ? av.error.code : 'ninguno';
                    motivoFallo = 'regenerado pero sin frames';
                    detalle = `bytes=${sz}, error=${codErr}, rs=${r2.rs}, play=${r2.playErr || 'ok'}, buf=${r2.buf.toFixed(2)}`;
                  }
                } else {
                  motivoFallo = 'la regeneración no produjo archivo';
                }
              } catch (e) { avOk = false; motivoFallo = 'regeneración fallida: ' + ((e && e.message) || 'error desconocido'); }
            }
          }
          if (!avOk) {
            const lineaFallo = `${formatoTiempo(a.en)} — ${motivoFallo}${detalle ? ` (${detalle})` : ''}`;
            // Solo se corta la descarga si no hay con qué pintar la animación.
            // El resto se avisa pero se sigue: el segmento usa la imagen fija
            // e incluso puede cargar el vídeo a mitad de grabación.
            if (motivoFallo === 'falta el dibujo o la imagen base para regenerarlo') animsFallidas.push(lineaFallo);
            else animsAvisos.push(lineaFallo);
          }
          // Dibujo final como respaldo: si el vídeo carga pero luego no da
          // frames al grabar, se pinta esto en vez de dejar congelado el base.
          let fbImg = null;
          try {
            if (a.img) {
              const im = await mkImg(a.img);
              if (im && im.complete && im.naturalWidth > 0) fbImg = im;
            }
          } catch (_) { fbImg = null; }
          segs.push({ el: av, src: a.src, desde: 0, hasta: a.dur, esAnim: true, nombre, fbImg });
          totalDur += a.dur;
          cursor = a.en;
        }
        segs.push({ el: base, src: baseSrc, desde: cursor, hasta: fin, nombre });
        totalDur += fin - cursor;
      }
      rangos[rangos.length - 1][1] = segs.length;
    }
    // Clamp: recortar segmentos de video base que se pasen de la duracion real.
    // Evita que la grabacion intente leer mas alla del final y se quede congelada.
    if (Number.isFinite(duracion) && duracion > 0) {
      for (const s of segs) {
        if (!s.kind && !s.esAnim && s.tipo !== 'imagen' && s.el === base) {
          if (s.desde >= duracion) { s.desde = duracion; s.hasta = duracion; }
          else if (s.hasta > duracion) s.hasta = duracion;
        }
      }
      const antes = segs.length;
      for (let i = segs.length - 1; i >= 0; i--) {
        const s = segs[i];
        if (!s.kind && !s.esAnim && s.tipo !== 'imagen' && s.el === base && !(s.hasta - s.desde > 0.05)) {
          segs.splice(i, 1);
        }
      }
      if (segs.length !== antes) console.log('[PrepararSegmentos] descartados', antes - segs.length, 'segmentos base por clamp');
    }
    const esVideoSeg = (s) => s && !s.kind && s.el && s.el.tagName !== 'IMG';
    // Si hay animaciones en la hoja pero ninguna cae en los recortes, saldría
    // una descarga sin animaciones sin explicación: se avisa para revisar
    // sus tiempos. Con que una caiga, silencio (lo normal).
    try {
      const nAnimsHoja = (capturas || []).filter(c => c && c.videoUrl && c.tiempo != null).length;
      const nAnimsUsadas = segs.filter(s => s && s.esAnim).length;
      if (nAnimsHoja > 0 && nAnimsUsadas === 0 && (validas || []).length > 1) {
        animsAvisos.push(`${nAnimsHoja} animaciones fuera de los recortes marcados: no salen en la descarga. Revisa sus tiempos.`);
      }
    } catch (_) {}
    // Sin clones: las transiciones comparten UN solo elemento reutilizado
    // (se crea al arrancar la primera y se re-posiciona en cada una). Crear
    // un clon por transición (26 en un montaje típico) con un seek cada uno
    // sobre el mismo fichero de 1 GB mataba la pestaña en preparación.
    for (let tk = validas.length - 1; tk >= 0; tk--) {
      const tl = validas[tk];
      if (!tl || tl.tipo !== 'transicion') continue;
      let ia = -1;
      for (let s = rangos[tk][0] - 1; s >= 0; s--) { if (segs[s] && !segs[s].kind) { ia = s; break; } }
      let ib = -1;
      for (let s = rangos[tk][1]; s < segs.length; s++) { if (segs[s] && !segs[s].kind) { ib = s; break; } }
      if (ia < 0 || ib < 0 || ia === ib) continue;
      const A = segs[ia];
      const B = segs[ib];
      let d = Math.max(0.3, tl.duracion || 2);
      d = Math.min(d, A.hasta - A.desde, B.hasta - B.desde);
      if (!(d >= 0.2) || !(A.hasta > A.desde) || !(B.hasta > B.desde)) continue;
      if (esVideoSeg(A)) A.hasta = Math.max(A.desde + 0.1, A.hasta - d / 2);
      if (esVideoSeg(B)) B.desde = Math.min(B.hasta - 0.1, B.desde + d / 2);
      // elB arranca d/2 antes del inicio recortado (= head real de B): así la
      // transición muestra contenido legítimo y B continúa con solo d/2 de
      // solape dissolve en vez de repetir d segundos (frames cruzados).
      const bDesdeVal = esVideoSeg(B) ? Math.max(0, B.desde - d / 2) : 0;
      const esVideoB = esVideoSeg(B) && B.src;
      // elB se rellena al arrancar la transición (ver asegurarElB): solo hay
      // una en pantalla a la vez. Si B no es vídeo con fuente, se usa su
      // propio elemento como hasta ahora.
      segs.splice(ib, 0, { kind: tl.modelo || 'crossfade', elA: A.el, aDesde: esVideoSeg(A) ? Math.max(A.desde, A.hasta - d / 2) : 0, elB: esVideoB ? null : B.el, bSrc: esVideoB ? B.src : null, bDesde: bDesdeVal, desde: 0, hasta: d, nombre: '' });
      // B continúa donde termina la transición (b0+d): sin salto atrás ni
      // repetición del head ya mostrado. Duración total -d/2 por transición.
      if (esVideoSeg(B)) B.desde = Math.min(B.hasta - 0.1, B.desde + d / 2);
    }
    totalDur = segs.reduce((s, x) => s + Math.max(0, (x.hasta ?? 0) - (x.desde ?? 0)), 0);
    const segsOk = segs.filter(s => s.hasta > s.desde);
    if (!segsOk.length) return null;
    // Último segmento que usa cada elemento (como el/elA/elB): durante la
    // grabación se liberan los que quedan atrás (ventana deslizante) para
    // no tener N decodificadores con el fichero en memoria.
    const ultimoUso = new Map();
    try {
      segsOk.forEach((s, idx) => {
        for (const elx of [s.el, s.elA, s.elB]) {
          if (elx && elx.tagName !== 'IMG') ultimoUso.set(elx, idx);
        }
      });
    } catch (_) {}
    const nombreBase = o.nombreCustom
      || (o.videosBD && o.videosBD.length > 0 && o.videosBD[0].nombre ? String(o.videosBD[0].nombre).replace(/\.[^.]+$/, '') : null)
      || (o.archivoCortes && o.archivoCortes.name ? String(o.archivoCortes.name).replace(/\.[^.]+$/, '') : null)
      || (o.archivo && o.archivo.name ? String(o.archivo.name).replace(/\.[^.]+$/, '') : null)
      || 'montaje';
    return { segsOk, totalDur, nombreBase, animsFallidas, animsAvisos, ultimoUso };
  };

  // 'optimizarDespues' genera ademas la version optimizada del video recien
  // grabado. 'soloOptimizado' evita descargarlo sin optimizar, de modo que
  // el unico archivo que sale es el optimizado.
  // Escritura directa a disco. Sin esto, un montage largo se guarda entero en
  // memoria (unos 660 MB para 10 minutos) y la pestana se cae. Escribiendo cada
  // trozo segun llega, la memoria se queda en un trozo y nada mas.
  // Devuelve null si el navegador no lo soporta, y entonces se usa la via
  // normal con Blob.
  const pedirFicheroEnDisco = async (nombreSugerido, ext) => {
    try {
      if (typeof window === 'undefined' || typeof window.showSaveFilePicker !== 'function') return null;
      const handle = await window.showSaveFilePicker({
        suggestedName: nombreSugerido,
        types: [{ description: 'Video', accept: { 'video/*': ['.' + ext] } }],
      });
      const stream = await handle.createWritable();
      let cadena = Promise.resolve();
      let error = null;
      // Si mediabunny toma el stream (vía de disco por WebCodecs), él lo
      // cierra al finalizar y aquí no hay que cerrarlo dos veces.
      let entregado = false;
      return {
        escribir: (datos) => {
          cadena = cadena.then(() => stream.write(datos)).catch((e) => { error = error || e; });
        },
        cerrar: async () => {
          if (entregado) return;
          await cadena;
          await stream.close();
          if (error) throw error;
        },
        stream,
        marcarEntregado: () => { entregado = true; },
      };
    } catch (e) {
      return null;
    }
  };

  // ---------------------------------------------------------------------------
  // Exportación por ffmpeg en el servidor (localhost:3001, endpoint /api/montaje)
  // ---------------------------------------------------------------------------
  // El navegador solo manda el plan (tramos de la caché + clips + imágenes) y
  // los ficheros sueltos; el servidor extrae, normaliza a 1280x720@25 y
  // concatena con ffmpeg nativo. Se ahorra la grabación en tiempo real.
  // Todo fallo devuelve false y la descarga sigue por la ruta de siempre
  // (canvas), así que nunca se pierde el trabajo.
  const SERVIDOR_MONTAJE = 'http://localhost:3001';
  // Interruptor de la ruta que compone el montaje con ffmpeg en el servidor.
  //
  // Con el servidor encendido, cada descarga intentaba subir el video de partida
  // entero (en este caso 8 GB) antes de poder componer nada. Con "descargar cada
  // uno por separado" eso se repite por cada clip, y un corte de 10 s se quedaba
  // esperando una subida de 8 GB.
  //
  // Encendida de nuevo: la descarga por canvas graba en tiempo real, asi que un
  // corte de 10 s tarda 10 s. Con el servidor, el corte se hace con ffmpeg
  // nativo y son segundos.
  //
  // La contrapartida es que el servidor necesita el video de partida. Se sube
  // ENTERO una sola vez (unos 8 GB por localhost, unos minutos) y a partir de ahi
  // se compara por tamano y no se vuelve a subir. El fallo anterior era que
  // "descargar cada uno por separado" repetia la subida por cada clip.
  //
  // Con el servidor apagado (o apagando este interruptor) se vuelve a la
  // grabacion por canvas y no se sube nada.
  const VIA_NATIVA_ACTIVA = true;

  const animsSinVideoDe = (validas) => {
    const fuera = [];
    for (const l of validas) {
      if (!l || l.videoUrl || l.imagenUrl || l.tipo === 'transicion') continue;
      if (l.inicio == null || l.fin == null) continue;
      const ini = Math.max(0, l.inicio);
      const fin = Math.max(ini + 0.5, l.fin);
      for (const c of (capturas || [])) {
        if (!c || c.videoUrl || c.tiempo == null) continue;
        const tieneDibujo = (Array.isArray(c.figuras) && c.figuras.length > 0) || c.dataUrl || c.baseDataUrl;
        if (!tieneDibujo) continue;
        if (c.tiempo >= ini && c.tiempo <= fin && !fuera.includes(c)) fuera.push(c);
      }
    }
    return fuera;
  };

  const avisoAnimsSinVideo = (animsSinVideo) => {
    const mins = [...new Set(animsSinVideo.map(c => {
      const t = Math.max(0, Math.floor(Number(c.tiempo) || 0));
      return Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0');
    }))].join(', ');
    return `Hay ${animsSinVideo.length} animación(es) sin vídeo generado (${mins}). Pulsa «Regenerar vídeos» y vuelve a descargar.`;
  };

  const blobDesdeUrl = async (u) => {
    if (!u) return null;
    try {
      const r = await fetch(u);
      if (!r || !r.ok) return null;
      const b = await r.blob();
      return b && b.size > 0 ? b : null;
    } catch (_) { return null; }
  };

  const duracionDeVideo = (u) => new Promise((res) => {
    let hecho = false;
    const fin = (d) => { if (hecho) return; hecho = true; res(d); };
    try {
      const v = document.createElement('video');
      v.muted = true; v.preload = 'metadata'; v.src = u;
      v.onloadedmetadata = () => { const d = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0; try { v.removeAttribute('src'); v.load(); } catch (_) {} fin(d); };
      v.onerror = () => fin(0);
      setTimeout(() => fin(0), 15000);
    } catch (_) { fin(0); }
  });

  const extDeBlob = (b) => {
    const t = (b && b.type) || '';
    if (/mp4|mpeg-4/.test(t)) return '.mp4';
    if (/webm/.test(t)) return '.webm';
    if (/png/.test(t)) return '.png';
    if (/jpe?g/.test(t)) return '.jpg';
    if (/gif/.test(t)) return '.gif';
    if (/webp/.test(t)) return '.webp';
    return '';
  };

  // Reparto idéntico a prepararSegmentos: trocea la base por las animaciones
  // que caen dentro del corte e inserta cada animación como clip aparte.
// Why the fast path was skipped. Without this the download quietly falls back to
  // canvas and there is no way to know what was missing without repeating the
  // whole cycle. It gets appended to the report at the end.
  const motivoViaRapida = useRef('');

  // El 100% se queda puesto a proposito para que se vea que la descarga ha
  // terminado, pero antes se quedaba para siempre y el boton decia
  // '100% Descargar' en lugar de 'Descargar'. A los 4 segundos de acabar, el
  // progreso vuelve a cero.
  useEffect(() => {
    if (progresoDescarga < 100 || descargandoMontaje || optimizando) return;
    const t = setTimeout(() => {
      try { setProgresoDescarga(0); } catch (_) {}
    }, 4000);
    return () => clearTimeout(t);
  }, [progresoDescarga, descargandoMontaje, optimizando]);

  const nombreBaseDeMontaje = (nombreCustom) => (nombreCustom
    || (videosBD && videosBD.length > 0 && videosBD[0].nombre ? String(videosBD[0].nombre).replace(/\.[^.]+$/, '') : null)
    || (archivoCortes && archivoCortes.name ? String(archivoCortes.name).replace(/\.[^.]+$/, '') : null)
    || (archivo && archivo.name ? String(archivo.name).replace(/\.[^.]+$/, '') : null)
    || 'montaje');

  // Sube un clip de animacion o una imagen. El servidor los guarda por el hash
  // del contenido, asi que volver a usar el mismo no cuesta nada. Se cachea por
  // URL en esta sesion para no repetir la subida dentro del mismo montaje.
  const subirRecurso = async (url, cache) => {
    if (cache && cache.has(url)) return cache.get(url);
    const b = await blobDesdeUrl(url);
    if (!b || !b.size) return null;
    const r = await fetchConTimeout(SERVIDOR_MONTAJE + '/api/recurso', {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: b,
    }, 120000);
    if (!r || !r.ok) return null;
    const d = await r.json().catch(() => null);
    if (!d || !d.ok || !d.id) return null;
    const v = { id: d.id, ext: d.ext };
    if (cache) cache.set(url, v);
    return v;
  };

  // Mismo reparto que prepararSegmentos: trocea la base por las animaciones que
  // caen dentro del corte y encaja cada animacion como clip aparte. La diferencia
  // con la version anterior es que los clips y las imagenes se suben antes a
  // /api/recurso y en el plan solo viaja su id, en vez de mandar los ficheros
  // dentro del POST del montaje.
const longitudDe = (it) => (it.tipo === 'fuente' ? (Number(it.fin) - Number(it.ini)) : (it.tipo === 'imagen' ? Number(it.dur) : (Number(it.hasta) - Number(it.desde))));
  const acortarCola = (it, m) => {
    if (it.tipo === 'fuente') it.fin = Number(it.fin) - m;
    else if (it.tipo === 'imagen') it.dur = Number(it.dur) - m;
    else if (it.tipo === 'clip') it.hasta = Number(it.hasta) - m;
  };
  const avanzarCabeza = (it, m) => {
    if (it.tipo === 'fuente') it.ini = Number(it.ini) + m;
    else if (it.tipo === 'imagen') it.dur = Number(it.dur) - m;
    else if (it.tipo === 'clip') it.desde = Number(it.desde) + m;
  };
  // El trozo de un item que se usa como operando de un fundido. 'cola' es la
  // parte final (m milisegundos antes del final), 'cabeza' es la parte inicial.
  const operandoDe = (it, colaMs) => {
    if (it.tipo === 'fuente') return { origen: 'fuente', ini: colaMs ? Number(it.fin) - colaMs : Number(it.ini) };
    // Una imagen es un fotograma fijo: no hay punto de Seek, siempre desde 0.
    if (it.tipo === 'imagen') return { origen: 'recurso', id: it.id, ext: it.ext, desde: 0 };
    return { origen: 'recurso', id: it.id, ext: it.ext, desde: colaMs ? Number(it.hasta) - colaMs : Number(it.desde) };
  };

  const construirPlanMontaje = async (validas, videoDur) => {
    const baseSrc = cortesVideoUrl || videoUrlCortes || videoUrl;
    if (!baseSrc && validas.some(l => l.inicio != null)) return null;
    const cache = new Map();
    const asegurar = async (url) => {
      if (cache.has(url)) return cache.get(url);
      const r = await subirRecurso(url, cache);
      if (!r) return null;
      const v = { id: r.id, ext: r.ext };
      cache.set(url, v);
      return v;
    };

    // Fase 1: cada fila se convierte en sus trozos de contenido. Las
    // transiciones se anotan en la posicion donde caen, entre dos trozos.
    const trozos = [];
    const transPorPos = new Map();
    const diag = { lineas: validas.length, lineasSinTrozos: [], trozosDescartados: 0 };
    for (const linea of validas) {
      if (!linea) return null;
      if (linea.tipo === 'transicion') {
        // transPorPos guarda en que indice de trozo cae la union
        transPorPos.set(trozos.length - 1, { dur: Math.max(0.3, Number(linea.duracion) || 2), modelo: linea.modelo || 'crossfade' });
        continue;
      }
      const nombre = (linea.concepto || '').trim();
      const trozosAntes = trozos.length;
      if (linea.tipo === 'imagen' && linea.imagenUrl) {
        const r = await asegurar(linea.imagenUrl);
        if (!r) return null;
        trozos.push({ tipo: 'imagen', id: r.id, ext: r.ext, dur: 4, desde: 0, hasta: 4, nombre });
      } else if (linea.videoUrl) {
        const r = await asegurar(linea.videoUrl);
        if (!r) return null;
        const d = (Number(linea.duracion) > 0 ? Number(linea.duracion) : (await duracionDeVideo(linea.videoUrl))) || 5;        if (!(d > 0.1)) return null;
        trozos.push({ tipo: 'clip', id: r.id, ext: r.ext, desde: 0, hasta: d, nombre });
      } else if (linea.inicio != null && linea.fin != null && baseSrc) {
        const ini = Math.max(0, linea.inicio);
        const fin = Math.max(ini + 0.5, linea.fin);
        const anims = (capturas || [])
          .filter(c => c && c.videoUrl && c.tiempo != null && c.tiempo >= ini && c.tiempo <= fin)
          .map(c => ({ src: c.videoUrl, en: c.tiempo, dur: c.duracionAnim || 4, cap: c }))
          .sort((a, b) => a.en - b.en);
        let cursor = ini;
        for (const a of anims) {
          // Mismo filtro de bordes que en prepararSegmentos.
          if (!(a.en >= cursor && a.en <= fin)) continue;
          if (a.en - cursor > 0.05) trozos.push({ tipo: 'fuente', ini: cursor, fin: a.en, nombre });
          // URL regenerada en esta sesion: el estado puede seguir apuntando al
          // blob roto.
          try {
            if (a.cap && a.cap.id != null && animsRegenRef.current.has(a.cap.id)) a.src = animsRegenRef.current.get(a.cap.id);
          } catch (_) {}
          const r = await asegurar(a.src);
          if (!r) return null;
          trozos.push({ tipo: 'clip', id: r.id, ext: r.ext, desde: 0, hasta: a.dur, nombre });
          cursor = a.en;
        }
        if (fin - cursor > 0.05) trozos.push({ tipo: 'fuente', ini: cursor, fin, nombre });
      } else {
        return null;
      }
      if (trozos.length === trozosAntes) diag.lineasSinTrozos.push(nombre || ('#' + (linea.inicio != null ? Math.round(linea.inicio) + 's' : '?')));
    }
    if (!trozos.length) return null;

    // Clamp: recortar trozos 'fuente' que se pasen de la duracion del video base.
    // Evita que el servidor intente extraer mas alla del final y el montaje se quede corto.
    if (Number.isFinite(videoDur) && videoDur > 0) {
      for (const t of trozos) {
        if (t.tipo === 'fuente') {
          if (t.ini >= videoDur) { t.ini = videoDur; t.fin = videoDur; }
          else if (t.fin > videoDur) t.fin = videoDur;
        }
      }
      // Descartar trozos de longitud cero o negativa tras el clamp
      const antes = trozos.length;
      for (let i = trozos.length - 1; i >= 0; i--) {
        if (trozos[i].tipo === 'fuente' && !(trozos[i].fin - trozos[i].ini > 0.05)) {
          trozos.splice(i, 1);
        }
      }
      if (trozos.length !== antes) diag.trozosDescartados = antes - trozos.length;
    }

    // Fase 2: aplicar los fundidos. Cada uno se come media duracion del final
    // del trozo anterior y media del principio del siguiente, y en su lugar se
    // encaja el fundido, igual que hace el bucle de dibujo del navegador.
    // IMPORTANTE: el operando B del fundido debe tomarse del trozo ORIGINAL
    // (head sin adelantar) y durar 'd' segundos. El siguiente tramo avanza 'd'
    // completo para continuar justo donde termina el fundido (sin salto atras
    // ni repeticion). Se deja un minimo de 0.1s en el siguiente tramo.
    const items = [];
    let durTotal = 0;
    for (let i = 0; i < trozos.length; i++) {
      const item = { ...trozos[i] };
      // 'bruto' se declara aqui y no dentro del if de abajo: se usa mas abajo,
      // al montar el tramo de transicion, y declarado dentro se quedaba fuera
      // de su alcance.
      const bruto = transPorPos.get(i);
      let mitad = 0;
      let operandoB = null;
      if (i + 1 < trozos.length && bruto) {
        const sig = trozos[i + 1];
        const d = Math.min(bruto.dur, longitudDe(item), longitudDe(sig));
        if (d >= 0.2) {
          mitad = d / 2;
          // Capturar operando B del trozo original (head sin recortar): el
          // fundido consumira d segundos de B empezando en su head original.
          operandoB = operandoDe(sig, 0);
          trozos[i + 1] = { ...sig };
          // Avanzar B en 'd' completo (como en el canvas): B continua donde
          // acaba el fundido. Clamp para dejar al menos 0.1s en el tramo B.
          const avance = Math.min(d, longitudDe(sig) - 0.1);
          if (avance > 0) avanzarCabeza(trozos[i + 1], avance);
        }
      }
      if (mitad > 0) acortarCola(item, mitad);
      if (longitudDe(item) > 0.05) { items.push(item); durTotal += longitudDe(item); }
      if (mitad > 0 && trozos[i + 1] && longitudDe(trozos[i + 1]) > 0.05 && operandoB) {
        items.push({ tipo: 'transicion', dur: mitad * 2, modelo: (bruto && bruto.modelo) || 'crossfade', a: operandoDe(item, mitad), b: operandoB, nombre: '' });
        durTotal += mitad * 2;
      }
    }
    if (!items.length) return null;
    return { items, durTotal, diag };
  };

  const saludarServidor = async () => {
    try {
      const r = await fetchConTimeout(SERVIDOR_MONTAJE + '/api/cortar', { method: 'GET' }, 4000);
      if (!r || !r.ok) return null;
      const d = await r.json().catch(() => null);
      return d && d.ok ? d : null;
    } catch (_) { return null; }
  };

  // La carpeta fija del servidor ('futbol\videos') solo la puede escribir el
  // servidor: el navegador no tiene acceso a la ruta. Se usa una estrategia
  // hibrida para cargar el video de partida:
  //   1) Rapida: se manda solo nombre y tamano a /api/videos/copiar. Si el
  //      servidor ya tiene el fichero en su disco (o en su cache) con ese mismo
  //      nombre y tamano, lo copia alla sin subir nada: instantaneo, evita
  //      subir GB por el navegador.
  //   2) Fallback: si el servidor no lo encuentra en disco, se sube el archivo
  //      entero por /api/upload (multipart). Mas lento, pero fiable aunque el
  //      fichero no este en el equipo del servidor.
  const COPIAS_KEY = 'videos_copiados';
  const copiarVideoAlServidor = async (file) => {
    try {
      if (!file || !file.name || !(file.size > 0)) return;
      const apuntarCopia = () => {
        try {
          const prev = JSON.parse(localStorage.getItem(COPIAS_KEY) || '[]');
          const lista = Array.isArray(prev) ? prev : [];
          if (!lista.includes(file.name)) lista.push(file.name);
          localStorage.setItem(COPIAS_KEY, JSON.stringify(lista));
        } catch (_) {}
      };

      // 1) Via rapida: nombre + tamano. El servidor busca en disco/cache.
      setAvisoCopia({ estado: 'copiando', texto: 'Buscando «' + file.name + '» en el servidor…' });
      let rapida = null;
      try {
        const rc = await fetchConTimeout(SERVIDOR_MONTAJE + '/api/videos/copiar', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ nombre: file.name, size: file.size }),
        }, 20000);
        if (rc && rc.ok) rapida = await rc.json().catch(() => null);
      } catch (_) { rapida = null; }

      if (rapida && rapida.ok) {
        apuntarCopia();
        setAvisoCopia({ estado: 'ok', texto: 'Vídeo copiado en el servidor' + (rapida.ms ? ' (' + rapida.ms + ' ms)' : '') });
        return;
      }

      // 2) Fallback: subir el archivo entero.
      setAvisoCopia({ estado: 'copiando', texto: 'Subiendo «' + file.name + '» al servidor…' });
      const fd = new FormData();
      fd.append('video', file);
      const r = await fetchConTimeout(SERVIDOR_MONTAJE + '/api/upload', {
        method: 'POST',
        body: fd,
      }, 600000);
      if (!r || !r.ok) { setAvisoCopia({ estado: 'mal', texto: 'El servidor no respondió al subir el vídeo' }); return; }
      const d = await r.json().catch(() => null);
      if (!d) { setAvisoCopia({ estado: 'mal', texto: 'El servidor no devolvió nada al subir el vídeo' }); return; }
      if (d.ok) {
        apuntarCopia();
        setAvisoCopia({ estado: 'ok', texto: 'Vídeo subido al servidor' + (d.ms ? ' (' + (d.ms / 1000).toFixed(1) + ' s)' : '') });
      } else {
        setAvisoCopia({ estado: 'mal', texto: d.motivo ? ('No se pudo subir: ' + d.motivo) : ('Error subiendo «' + file.name + '»') });
      }
    } catch (_) {
      setAvisoCopia({ estado: 'mal', texto: 'No se pudo subir el vídeo al servidor' });
    }
  };

  const borrarVideosCopiados = async () => {
    let nombres = [];
    try { nombres = JSON.parse(localStorage.getItem(COPIAS_KEY) || '[]') || []; } catch (_) {}
    if (!Array.isArray(nombres) || !nombres.length) return;
    try {
      const r = await fetchConTimeout(SERVIDOR_MONTAJE + '/api/videos/borrar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nombres }),
      }, 15000);
      // La lista solo se olvida si el servidor confirmo: si esta apagado, el
      // siguiente arranque o limpieza vuelve a intentarlo.
      if (r && r.ok) localStorage.removeItem(COPIAS_KEY);
    } catch (_) {}
  };

  // Vídeo de partida del que salen los tramos. Hace falta saber cuál es:
  // si no coincide con la caché del servidor, los tramos saldrían de otro
  // vídeo y los tiempos no cuadrarían.
  //
  // Devuelve también el tamaño sin leer el vídeo si se conoce: comparar con la
  // caché del servidor es gratis, en cambio leer 1 GB para eso costaba casi un
  // minuto en cada descarga.
  const fuenteDeTramos = async () => {
    const baseSrc = cortesVideoUrl || videoUrlCortes || videoUrl;
    if (!baseSrc) return null;
    const meta = (cortesVideoUrl || videoUrlCortes) ? (cortesArchivo || archivoCortes) : archivo;
    if (meta && meta.blob && meta.blob.size > 0) return { blob: meta.blob, size: meta.blob.size, nombre: meta.name || 'video' };
    if (meta instanceof Blob && meta.size > 0) return { blob: meta, size: meta.size, nombre: meta.name || 'video' };
    if (meta && typeof meta.size === 'number' && meta.size > 0) return { size: meta.size, nombre: meta.name || 'video' };
    if (/^(blob:|data:)/.test(baseSrc)) {
      const b = await blobDesdeUrl(baseSrc);
      if (b) return { blob: b, size: b.size, nombre: (meta && meta.name) || 'video' };
    }
    return null;
  };

  const TAMANO_FRAGMENTO = 64 * 1024 * 1024;
  const subirFuenteAlServidor = async (blob, nombre, onProg) => {
    if (blob.size > 256 * 1024 * 1024) {
      const total = Math.ceil(blob.size / TAMANO_FRAGMENTO);
      const initResp = await fetchConTimeout(SERVIDOR_MONTAJE + '/api/upload-init', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ totalChunks: total, name: nombre || 'video' }),
      }, 30000);
      if (!initResp || !initResp.ok) throw new Error('No se pudo iniciar la subida');
      const datos = await initResp.json().catch(() => ({}));
      const uploadId = datos && datos.uploadId;
      if (!uploadId) throw new Error('El servidor no devolvió el id de subida');
      for (let i = 0; i < total; i++) {
        if (cancelarDescargaRef.current) throw new Error('Descarga cancelada');
        const parte = blob.slice(i * TAMANO_FRAGMENTO, Math.min((i + 1) * TAMANO_FRAGMENTO, blob.size));
        const fd = new FormData();
        fd.append('uploadId', uploadId);
        fd.append('index', String(i));
        fd.append('chunk', parte, 'chunk');
        let ok = false;
        let ultimo = null;
        for (let intento = 0; intento < 3 && !ok; intento++) {
          try {
            const r = await fetch(SERVIDOR_MONTAJE + '/api/upload-chunk', { method: 'POST', body: fd });
            if (!r.ok) { const ed = await r.json().catch(() => ({})); throw new Error((ed && ed.error) || 'Error en fragmento'); }
            ok = true;
          } catch (e) { ultimo = e; await new Promise((res) => setTimeout(res, 1000)); }
        }
        if (!ok) throw ultimo || new Error('Fragmento fallido');
        if (onProg) onProg((i + 1) / total);
      }
      const finResp = await fetchConTimeout(SERVIDOR_MONTAJE + '/api/upload-complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uploadId }),
      }, 300000);
      if (!finResp || !finResp.ok) throw new Error('Error completando la subida');
      return;
    }
    await new Promise((resolve, reject) => {
      const fd = new FormData();
      fd.append('video', blob, nombre || 'video');
      const xhr = new XMLHttpRequest();
      xhr.open('POST', SERVIDOR_MONTAJE + '/api/upload');
      if (onProg) xhr.upload.onprogress = (e) => { if (e.lengthComputable && e.total) onProg(e.loaded / e.total); };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) { resolve(); return; }
        let msg = 'Error al subir el vídeo';
        try { const d = JSON.parse(xhr.response); if (d && d.error) msg = d.error; } catch (_) {}
        reject(new Error(msg));
      };
      xhr.onerror = () => reject(new Error('No se pudo conectar con el servidor'));
      xhr.ontimeout = () => reject(new Error('La subida se cortó'));
      xhr.timeout = 600000;
      xhr.send(fd);
    });
  };

const descargarDesdeServidor = async (lineas, nombreCustom, destinoDisco = null) => {
    const t0 = performance.now();
    if (!VIA_NATIVA_ACTIVA) { motivoViaRapida.current = 'la via nativa esta desactivada'; return false; }
    let entregaOk = false;
    motivoViaRapida.current = '';
    try { cancelarDescargaRef.current = false; } catch (_) {}
    try { setInformeDescarga(''); } catch (_) {}
    try {
      // El servidor siempre devuelve MP4: si este navegador solo sabe grabar
      // WebM, el nombre del fichero guardado no cuadra.
      if (mimeDescarga().ext !== 'mp4') { motivoViaRapida.current = 'este navegador no graba MP4'; return false; }
      const validas = (lineas || []).filter(l => l && (l.imagenUrl || l.videoUrl || (l.inicio != null && l.fin != null) || l.tipo === 'transicion'));
      if (!validas.length) { motivoViaRapida.current = 'no hay filas validas'; return false; }
      const baseSrc = cortesVideoUrl || videoUrlCortes || videoUrl;
      if (!baseSrc && validas.some(l => l.inicio != null)) { motivoViaRapida.current = 'no hay video base cargado'; return false; }
      const animsSinVideo = animsSinVideoDe(validas);
      if (animsSinVideo.length) { setAviso(avisoAnimsSinVideo(animsSinVideo)); motivoViaRapida.current = 'hay animaciones todavia sin video generado'; return false; }

      const salud = await saludarServidor();
      if (!salud) { motivoViaRapida.current = 'el servidor del puerto 3001 no responde'; return false; }
      const tPlan0 = performance.now();
      const plan = await construirPlanMontaje(validas, duracion);
      const tPlanMs = performance.now() - tPlan0;
      if (!plan || !plan.items.length) { motivoViaRapida.current = 'no se pudo armar el plan: una fila sin metraje, o un clip o imagen que no se pudo subir'; return false; }

      // De donde sale el video de partida: primero la carpeta fija 'videos'
      // del servidor (mismo nombre y tamano = cero subidas, todo local), luego
      // su cache y solo como ultimo recurso subir los GB.
      let tFuenteMs = 0;
      let tLecturaMs = 0;
      let tSubidaMs = 0;
      let tServidorMs = 0;
      let servidorContenido = 0;
      let servidorReal = 0;
      let servidorOmitidos = 0;
      let tEntregaMs = 0;
      let origen = null;
      if (plan.items.some(it => it.tipo === 'fuente')) {
        const fuente = await fuenteDeTramos();
        if (!fuente) { motivoViaRapida.current = 'no se encontro el video de partida en el navegador'; return false; }
        const tam = Number(fuente.size) || 0;
        origen = { nombre: String(fuente.nombre || ''), size: tam };
        const enCarpetaFuente = (salud.videos || []).some(v => v && Number(v.size) === tam
          && String(v.name || '').toLowerCase() === origen.nombre.toLowerCase());
        // Comparar por tamano con lo que ya tiene el servidor. Si coincide no se
        // sube nada, y si ya se conoce el tamano tampoco hace falta leer el video.
        const coincide = !!salud.cached && tam > 0 && Number(salud.cachedSize) === tam;
        if (!enCarpetaFuente && !coincide) {
          let blob = fuente.blob;
          if (!blob) {
            const tLec = performance.now();
            blob = await blobDesdeUrl(baseSrc);
            tLecturaMs = performance.now() - tLec;
            if (!blob) { motivoViaRapida.current = 'no se pudo leer el video del navegador'; return false; }
          }
          // Se ensena que hay en cache y que se sube: si no coinciden, la subida
          // de GB es esperable una vez; si se repite siempre, la cache tiene
          // otro video y hay que revisarlo.
          const mb = (n) => (Number(n) > 0 ? Math.round(Number(n) / 1048576) + ' MB' : '?');
          setAviso('Subiendo el video de partida al servidor (' + mb(blob.size) + '; en cache: ' + (salud.cachedName || 'vacio') + ' ' + mb(salud.cachedSize) + ')...');
          const tSub = performance.now();
          try {
            await subirFuenteAlServidor(blob, fuente.nombre, (p) => setProgresoDescarga(Math.round(p * 35)));
          } finally { tFuenteMs = performance.now() - tSub; setAviso(''); }
        }
      }

      setDescargandoMontaje(true);
      setOptimaEnDosFases(false);
      setProgresoDescarga(0);
      if (cancelarDescargaRef.current) return false;
      try {
        const tPrep0 = performance.now();
        const nombreArchivo = nombreBaseDeMontaje(nombreCustom) + '.mp4';

        // El plan va entero en el POST y los clips ya estan subidos por
        // /api/recurso, asi que no hay ficheros que mandar aqui.
        const res = await new Promise((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          xhr.open('POST', SERVIDOR_MONTAJE + '/api/montaje');
          xhr.responseType = 'blob';
          xhr.timeout = 20 * 60 * 1000;
          xhr.upload.onload = () => { tSubidaMs = performance.now() - tPrep0; };
          // Mientras el servidor compone no llega ni un byte: la subida del plan
          // termina en el acto (son unos bytes de JSON) y el progreso de la
          // descarga no empieza hasta el final. Por eso la barra se quedaba
          // clavada en 50% durante los minutos de composicion y luego saltaba
          // de golpe al empezar a bajar el archivo.
          //
          // Ahora se mueve sola de forma estimada y asintotica: sube deprisa al
          // principio, se acerca al 88% sin llegar, y en cuanto llegan bytes del
          // archivo se pasa al 90% y ahi ya mide el descargon de verdad.
          const tIniBarra = performance.now();
          const msEstimados = Math.max(3000, (Number(plan.durTotal) || 10) / 2.5 * 1000);
          const barra = setInterval(() => {
            const t = (performance.now() - tIniBarra) / msEstimados;
            const p = 5 + 83 * (1 - Math.exp(-t));
            try { setProgresoDescarga(Math.min(88, Math.round(p))); } catch (_) {}
          }, 350);
          const pararBarra = () => { try { clearInterval(barra); } catch (_) {} };
          xhr.upload.onload = () => { tSubidaMs = performance.now() - tPrep0; };
          xhr.onprogress = (e) => {
            if (e.lengthComputable && e.total && e.loaded > 0) {
              pararBarra();
              setProgresoDescarga(90 + Math.min(9, Math.round((e.loaded / e.total) * 9)));
            }
          };
          xhr.onload = async () => {
                        pararBarra();
            tServidorMs = Number(xhr.getResponseHeader('X-Montaje-Ms')) || 0;
            const cabContenido = xhr.getResponseHeader('X-Montaje-Contenido');
            if (cabContenido != null) servidorContenido = Number(cabContenido) || 0;
            const cabReal = xhr.getResponseHeader('X-Montaje-Real');
            if (cabReal != null) servidorReal = Number(cabReal) || 0;
            const cabOmitidos = xhr.getResponseHeader('X-Montaje-Omitidos');
            if (cabOmitidos != null) servidorOmitidos = Number(cabOmitidos) || 0;
            if (xhr.status >= 200 && xhr.status < 300) {
              const b = xhr.response;
              if (!b || !b.size) { reject(new Error('El servidor devolvio un fichero vacio')); return; }
              resolve(b);
            } else {
              // El body lleva el motivo del rechazo; sin esto solo se sabia el
              // codigo, que no dice nada de por que se rechazo el plan.
              let detalle = '';
              try {
                const t = xhr.response && typeof xhr.response.text === 'function' ? await xhr.response.text() : '';
                if (t) { const j = JSON.parse(t); detalle = (j && j.error) ? j.error : t; }
              } catch (_) {}
              reject(new Error('El servidor respondio ' + xhr.status + (detalle ? ': ' + detalle : '')));
            }
          };
          xhr.onerror = () => { pararBarra(); reject(new Error('Sin conexion con el servidor')); };
          xhr.ontimeout = () => { pararBarra(); reject(new Error('El montaje en el servidor tardo demasiado')); };
          xhr.onabort = () => { pararBarra(); reject(new Error('Subida cancelada')); };
          try { xhrDescargaRef.current = xhr; } catch (_) {}
          try { xhr.setRequestHeader('Content-Type', 'application/json'); } catch (_) {}
          xhr.send(JSON.stringify({ segmentos: plan.items, ancho: 1280, alto: 720, origen }));
        });

        const t0Entrega = performance.now();
        entregaOk = true;
        setProgresoDescarga(100);
        if (destinoDisco) {
          destinoDisco.escribir(res);
          await destinoDisco.cerrar();
        } else {
          const url = URL.createObjectURL(res);
          const a = document.createElement('a');
          a.href = url;
          a.download = nombreArchivo;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          setTimeout(() => URL.revokeObjectURL(url), 5000);
          try { setUltimoVideo({ blob: res, nombre: nombreArchivo, mime: 'video/mp4', ext: 'mp4' }); } catch (_) {}
        }
        tEntregaMs = performance.now() - t0Entrega;

        const real = (performance.now() - t0) / 1000;
        const durTotal = plan.durTotal;
        const s1 = (ms) => (Number.isFinite(ms) && ms > 0 ? (ms / 1000).toFixed(1) + ' s' : null);
        const fases = [];
        if (tPlanMs > 0) fases.push('plan ' + s1(tPlanMs));
        if (tLecturaMs > 0) fases.push('lectura fuente ' + s1(tLecturaMs));
        if (tFuenteMs > 0) fases.push('subida fuente ' + s1(tFuenteMs));
        if (tServidorMs > 0) fases.push('servidor ' + s1(tServidorMs));
        if (tEntregaMs > 0) fases.push('entrega ' + s1(tEntregaMs));
        setInformeDescarga('Montaje de ' + formatoTiempo(durTotal) + ' en ' + formatoTiempo(real) + ' reales'
          + (plan.diag ? ' | ' + plan.diag.lineas + ' lineas → ' + plan.items.length + ' tramos'
            + (plan.diag.lineasSinTrozos.length ? ' (SIN METRAJE: ' + plan.diag.lineasSinTrozos.join(', ') + ')' : '') : '')
          + (() => {
            const c = { fuente: 0, clip: 0, imagen: 0, transicion: 0 };
            for (const it of plan.items) c[it.tipo] = (c[it.tipo] || 0) + 1;
            const d = Object.keys(c).filter((k) => c[k]).map((k) => c[k] + ' ' + k).join('+');
            let extra = ' | tipos: ' + (d || 'ninguno');
            if (servidorContenido > 0) {
              extra += ' | servidor: ' + formatoTiempo(servidorContenido);
              if (servidorContenido < durTotal - 1) extra += ' (¡el servidor descarto tramos!)';
            }
            if (servidorReal > 0) {
              extra += ' | real: ' + formatoTiempo(servidorReal);
              if (servidorContenido > 0 && servidorReal < servidorContenido - 2) extra += ' (¡salio menos de lo pedido!)';
            }
            if (servidorOmitidos > 0) extra += ' | ' + servidorOmitidos + ' fundido(s) sustituido(s) por corte seco';
            return extra;
          })());
        setAviso('');
        return true;
      } finally {
        // Al entregar, el boton se libera pero el 100% queda fijo hasta la
        // proxima descarga. Si fallo, reset completo.
        try { setDescargandoMontaje(false); } catch (_) {}
        if (!entregaOk) { try { setProgresoDescarga(0); } catch (_) {} }
      }
    } catch (e) {
      console.warn('Montaje en el servidor no disponible:', (e && e.message) || e);
      try { setAviso(''); } catch (_) {}
      if (!motivoViaRapida.current) motivoViaRapida.current = 'el servidor fallo: ' + ((e && e.message) || 'error desconocido');
      return false;
    }
  };
  // 'reindexar' recodifica el resultado antes de descargarlo, con un fotograma
  // clave cada segundo, que es lo que hace que se pueda avanzar rapido en
  // reproductores que no aguantan decodificar 3 s de 720p de golpe. Si no se
  // puede (fichero muy grande, sin ffmpeg o error), se entrega el crudo igual.
  const descargarLineas = async (lineas, nombreCustom, optimizarDespues = false, soloOptimizado = false, basePreargada = null, reindexar = false, destinoDisco = null) => {
    // Diagnostico de tiempos de esta descarga. Es un objeto mutable del ambito
    // de la funcion porque el informe se compone en rec.onstop, que se dispara
    // despues de que el bucle de grabacion termine: un useState no serviria,
    // la closure lo leeria con el valor viejo (null).
    const diag = { grabacionMs: 0, trimMs: 0, trimOk: false, reindexMs: 0, salidaKB: 0, textoBase: '' };
    // Publica el informe con lo que se sepa hasta ahora. Se llama desde el final
    // del bucle y desde rec.onstop porque el orden entre ambos NO esta
    // garantizado: rec.stop() dispara el evento 'stop' antes de que el bucle
    // termine, asi que onstop suele ir primero y encuentra todo a cero. Como el
    // objeto diag se va rellenando, el que publique el ultimo es el que ya tiene
    // las cuatro fases completas.
    const publicarInforme = () => {
      try {
        if (!diag.textoBase) return;
        setInformeDescarga((motivoViaRapida.current ? diag.textoBase + ' | VIA RAPIDA NO USADA: ' + motivoViaRapida.current : diag.textoBase)
          + ' | grabacion ' + (diag.grabacionMs / 1000).toFixed(1) + ' s'
          + ' | trim servidor ' + (diag.trimMs / 1000).toFixed(1) + ' s'
          + (diag.trimOk ? ' (nativo, ya reindexa)' : ' (no disponible)')
          + ' | reindex WASM ' + (diag.reindexMs / 1000).toFixed(1) + ' s'
          + ' | salida ' + diag.salidaKB + ' KB');
      } catch (_) {}
    };
    const validas = (lineas || []).filter(l => l && (l.imagenUrl || l.videoUrl || (l.inicio != null && l.fin != null) || l.tipo === 'transicion'));
    if (!validas.length) { setAviso('Marca el cuadrado de la fila para descargar'); return; }
    const baseSrc = cortesVideoUrl || videoUrlCortes || videoUrl;
    if (!baseSrc && validas.some(l => l.inicio != null)) { setAviso('Carga primero un vídeo para descargar'); return; }
    // Las animaciones sin vídeo generado no se pueden grabar: antes se
    // saltaban en silencio y el vídeo salía sin ellas. Se avisa y no se
    // descarga hasta pulsar «Regenerar vídeos».
    const animsSinVideo = animsSinVideoDe(validas);
    if (animsSinVideo.length) { setAviso(avisoAnimsSinVideo(animsSinVideo)); return; }
    setDescargandoMontaje(true);
      // A disco nunca hay segunda fase (ni recorte ni reindexado), así que la
      // barra va a escala completa desde el inicio en vez de quedarse en 50.
      setOptimaEnDosFases(!!((optimizarDespues || reindexar) && !destinoDisco));
    setProgresoDescarga(0);
    let canvas = null;
    let rec = null;
    const els = [];
    let totalDur = 0;
    let elapsedTotal = 0;
    let tGrabaDesde = 0;
    let tGrabStartWall = 0;
    let faseGrabacion = 'Grabando…';
    let tPrepDesde = 0;
    let tGrabaMs = 0;
    let tTrimMs = 0;
    let tEntregaMs = 0;
    let bytesGrabados = 0;
    let bpsSolicitado = 0;
    const lastProgRef = { current: -1 };
    const { mime, ext } = mimeDescarga();
    let entregaOk = false;
    try {
      tPrepDesde = performance.now();
      try { cancelarDescargaRef.current = false; } catch (_) {}
      try { setInformeDescarga(''); } catch (_) {}
      diagFase('Iniciando descarga…');
      diagIniciar();
      const baseSrc = cortesVideoUrl || videoUrlCortes || videoUrl;
      if (ext === 'webm') setAviso('Este navegador no soporta MP4: se descargará como WebM');
      const chunks = [];
      const mkVid = async (src) => {
        const vid = document.createElement('video');
        // 'metadata' y no 'auto': con 'auto' cada elemento se ponía a
        // descargar el fichero entero en segundo plano y con 20-30 filas la
        // pestaña moría por memoria a mitad de la preparación. Con
        // 'metadata' solo trae bajo demanda lo que reproduce. Sin
        // calentado: reproducir cada vídeo en preparación también tragaba
        // búfer; el primer fotograma llega al darle a play en su segmento
        // (las animaciones las verifica calentarAnim aparte).
        vid.muted = true; vid.playsInline = true; vid.preload = 'metadata'; vid.src = src;
        vid.style.cssText = 'position:fixed;opacity:0.01;pointerEvents:none;width:1px;height:1px;left:0;top:0;';
        document.body.appendChild(vid);
        els.push(vid);
        // Con tope: un vídeo que no arranca ni falla dejaba la descarga
        // colgada para siempre con el botón pillado.
        await new Promise((res) => { vid.onloadedmetadata = res; vid.onerror = res; setTimeout(res, 10000); });
        return vid;
      };
      const mkImg = async (u) => {
        const im = document.createElement('img');
        im.crossOrigin = 'anonymous';
        im.style.cssText = 'position:fixed;opacity:0.01;pointerEvents:none;width:1px;height:1px;left:0;top:0;';
        document.body.appendChild(im);
        els.push(im);
        await new Promise((res) => { im.onload = res; im.onerror = res; im.src = u; setTimeout(res, 10000); });
        return im;
      };
      let base = null;
      // 'basePreargada' evita releer el video de partida entero en cada clip
      // cuando se descargan varios por separado. No se mete en 'els' a proposito
      // para que la limpieza no lo quite.
      if (basePreargada) base = basePreargada;
      else if (baseSrc) base = await mkVid(baseSrc);
      try {
        if (base && base.tagName !== 'IMG' && (base.error || base.readyState === 0)) {
          try { els.forEach(v => { try { v.parentNode && v.parentNode.removeChild(v); } catch (_) {} }); } catch (_) {}
          setAviso('No se pudo cargar el vídeo de partida; recarga el vídeo e inténtalo de nuevo.');
          return;
        }
      } catch (_) {}
      const w = 1280, h = 720;
      canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      canvas.style.cssText = 'position:fixed;bottom:0;right:0;width:1px;height:1px;opacity:0.01;z-index:99999;';
      document.body.appendChild(canvas);
      const ctx = canvas.getContext('2d');
      const bps = (w * h >= 1920 * 1080) ? 30000000 : (w * h >= 1280 * 720) ? 16000000 : 10000000;
      bpsSolicitado = bps;
      // 25 fps en vez de 30: el origen es de 1080p y hay que descargarlo de
      // memoria, escalarlo a 720p, dibujarlo y codificarlo 30 veces por
      // segundo. A 30 el navegador no da abasto y el fotograma sale a bloques.
      // En un video de analisis el salto de 30 a 25 no se aprecia.
      // Grabación por WebCodecs (claves densas) cuando hay destino en disco
      // y MP4: el archivo se deja avanzar sin pixelarse. Si algo falla,
      // MediaRecorder de siempre.
      let grabWC = null;
      if (destinoDisco && ext === 'mp4' && typeof VideoEncoder !== 'undefined') {
        try {
          grabWC = await iniciarGrabacionWC(canvas, w, h, bps, destinoDisco, (n) => { bytesGrabados = Math.max(bytesGrabados, n); });
        } catch (e) { console.warn('WebCodecs no disponible, se usa MediaRecorder', e); grabWC = null; }
      }
      if (!grabWC) {
        rec = new MediaRecorder(canvas.captureStream(25), { mimeType: mime, videoBitsPerSecond: bps });
        rec.ondataavailable = (e) => {
          if (!e.data.size) return;
          bytesGrabados += e.data.size;
          if (destinoDisco) destinoDisco.escribir(e.data);
          else chunks.push(e.data);
        };
      }
      const prep = await prepararSegmentos({ validas, mkVid, mkImg, els, base, baseSrc, capturas, nombreCustom, videosBD, archivoCortes, archivo });
      if (!prep) { setAviso('Nada que descargar'); return; }
      if (prep.animsFallidas && prep.animsFallidas.length) {
        try { els.forEach(v => { try { v.parentNode && v.parentNode.removeChild(v); } catch (_) {} }); } catch (_) {}
        try { if (canvas && canvas.parentNode) canvas.parentNode.removeChild(canvas); } catch (_) {}
        setAviso(`No se pudo usar: ${prep.animsFallidas.join(' | ')}.`);
        return;
      }
      avisoPrepRef.current = '';
      if (prep.animsAvisos && prep.animsAvisos.length) {
        avisoPrepRef.current = `Animación con problemas: ${prep.animsAvisos.join(' | ')}. Si no carga durante la grabación, esa animación saldrá como imagen fija.`;
        setAviso(avisoPrepRef.current);
      }
      const segsOk = prep.segsOk;
      const ultimoUso = (prep && prep.ultimoUso) || new Map();
      totalDur = prep.totalDur;
      const nombreBase = prep.nombreBase;
      const nombreArchivo = `${nombreBase}.${ext}`;
      tGrabaDesde = performance.now();
      tGrabStartWall = Date.now();
      diagFase('Pre-dibujado…');
      // Pre-dibujar el primer frame ANTES de rec.start: si la grabación arranca
      // con el canvas vacío, los primeros ~0.15s salen negros (hasta que el
      // primer vídeo seekea y se dibuja). Con el frame ya pintado, el primer
      // chunk capturado tiene contenido real.
      try {
        const first = segsOk.length && segsOk[0].kind
          ? { el: segsOk[0].elA, desde: segsOk[0].aDesde }
          : segsOk[0];
        const fel = first && first.el;
        if (fel) {
          if (fel.tagName === 'IMG') {
            if (fel.complete) { try { ctx.globalAlpha = 1; ctx.drawImage(fel, 0, 0, w, h); } catch (_) {} }
          } else {
            const target = Math.max(0, Number(first.desde) || 0);
            try {
              if (Math.abs(fel.currentTime - target) > 0.05) {
                await new Promise((res) => {
                  let done = false;
                  const fin = () => { if (done) return; done = true; try { fel.removeEventListener('seeked', fin); } catch (_) {} res(); };
                  fel.addEventListener('seeked', fin, { once: true });
                  try { fel.currentTime = target; } catch (_) { fin(); }
                  setTimeout(fin, 900);
                });
              }
              try { await playConTope(fel, 8000); } catch (_) {}
            } catch (_) {}
            await Promise.race([new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))), new Promise((r) => setTimeout(r, 2000))]);
            try { ctx.globalAlpha = 1; ctx.drawImage(fel, 0, 0, w, h); } catch (_) { try { if (first && first.fbImg) ctx.drawImage(first.fbImg, 0, 0, w, h); } catch (_) {} }
          }
        }
      } catch (_) {}
      await new Promise((resolve) => {
        let terminado = false;
        let currentSeg = 0;
        let segElapsed = 0;
        let descargaHecha = false;
        let cierreForzoso = false;
        let finOk = false;
        // Sin rec en la vía WebCodecs: el cierre lo hace finalizarWC.
        if (rec) rec.onstop = async () => {
          // Cancelado: no se entrega nada, solo se cierra y resuelve.
          if (cancelarDescargaRef.current) {
            descargaHecha = true;
            try { setAviso('Descarga cancelada.'); } catch (_) {}
            try {
              if (destinoDisco) await Promise.race([destinoDisco.cerrar(), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout al cerrar')), 20000))]);
            } catch (_) {}
            finOk = true;
            try { resolve(); } catch (_) {}
            return;
          }
          // Se marca de inmediato, antes de cualquier await. El recorte contra
          // localhost:3001 puede tardar hasta 10s, y si el flag se pusiera
          // despues el fallback de 3s lo creeria "no descargado" y volveria a
          // exportar el video entero una segunda vez.
          descargaHecha = true;
          diagFase('Terminando grabación…');
          const tStop = performance.now();
          try { if (tGrabaDesde > 0) tGrabaMs = tStop - tGrabaDesde; } catch (_) {}
          let finalBlob = null;
          if (destinoDisco) {
            // El video ya esta escrito en disco trozo a trozo: no hay nada que
            // ensamblar en memoria, que es justo lo que reventaba la pestana.
            try { await Promise.race([destinoDisco.cerrar(), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout al cerrar')), 20000))]); } catch (e) { console.error('Error al escribir el fichero', e); }
            finalBlob = null;
          } else {
            try {
              const blob = new Blob(chunks, { type: mime });
              finalBlob = blob;
              try {
                // El recorte solo compensa en archivos pequeños: con el preset
                // del servidor uno grande nunca termina en los 10 s de tope y
                // cada intento deja al servidor codificando minutos en balde.
                // Sin recorte se entrega el crudo tal cual.
                if ((blob.size || 0) <= 48 * 1048576 && await trimDisponible()) {
                  diagFase('Recorte servidor…');
                  const t0Trim = performance.now();
                  const fd = new FormData();
                  fd.append('video', blob, `montaje.${ext}`);
                  fd.append('trimStart', '0.2');
                  fd.append('ext', ext);
                  const tTrim = performance.now();
                  const resp = await fetchConTimeout('http://localhost:3001/api/trim-webm', { method: 'POST', body: fd }, 10000);
                  if (resp && resp.ok) { finalBlob = await resp.blob(); diag.trimOk = true; }
                  diag.trimMs = Math.round(performance.now() - tTrim);
                  tTrimMs = performance.now() - t0Trim;
                }
              } catch (_) {}
            } catch (_) {
              finalBlob = new Blob(chunks, { type: mime });
            }
            // Reindexar antes de descargar: una clave por segundo para que el
            // archivo se pueda saltar. Si no se puede, se entrega el crudo, que
            // siempre se reproduce aunque tarde mas en saltar.
            //
            // Si el servidor ya ha recortado (/api/trim-webm responde ok) NO se
            // reindexa: ese endpoint ya reindexa en nativo con -g 30 y
            // +faststart, asi que hacerlo aqui con ffmpeg.wasm es un recodificado
            // completo del archivo entero que no aporta nada y cuesta la fase mas
            // cara de la descarga. Con el servidor off, o si el trim falla, se
            // sigue reindexando en WASM como hasta ahora.
            if (reindexar && !diag.trimOk) {
              diagFase('Reindexando…');
              const tRi = performance.now();
              try {
                const ri = await reindexarParaSalto(finalBlob, ext, mime);
                if (ri) finalBlob = ri;
              } catch (_) {}
              diag.reindexMs = Math.round(performance.now() - tRi);
            }
            // Sin segunda fase pendiente (recortó el servidor o no hay
            // reindexado), la entrega va a escala completa: antes se quedaba
            // en 50% y el 100% no se veía nunca.
            try { setOptimaEnDosFases(false); } catch (_) {}
            try { diag.salidaKB = Math.round((finalBlob.size || 0) / 1024); } catch (_) {}
            if (cancelarDescargaRef.current) {
              try { setAviso('Descarga cancelada.'); } catch (_) {}
              finOk = true;
              try { resolve(); } catch (_) {}
              return;
            }
            // Informe con el desglose de fases. Se compone aqui porque el trim y el
            // reindexado ocurren despues del bucle: mostrarlo antes daria un total
            // incompleto.
            publicarInforme();
            try { setUltimoVideo({ blob: finalBlob, nombre: nombreArchivo, mime, ext }); } catch (_) {}
          }
          const t0Entrega = performance.now();
          entregaOk = true;
          setProgresoDescarga(100);
          diagFase('Entregando…');
          if (!soloOptimizado && !destinoDisco) {
            const url = URL.createObjectURL(finalBlob);
            const a = document.createElement('a');
            a.href = url;
            a.download = nombreArchivo;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            setTimeout(() => URL.revokeObjectURL(url), 5000);
          }
          try { setAviso(avisoPrepRef.current || ''); } catch (_) {}
          if (optimizarDespues) {
            try { await optimizarUltimoVideo({ blob: finalBlob, nombre: nombreArchivo, mime, ext }); } catch (_) {}
          }
          try { tEntregaMs = performance.now() - t0Entrega; } catch (_) {}
          finOk = true;
          resolve();
        };
        // Cierre de la vía WebCodecs: se deja de alimentar, se vuelca el
        // codificador y se finaliza el MP4 (cierra el fichero). Equivale al
        // onstop de MediaRecorder para la vía de disco.
        const finalizarWC = async (g) => {
          if (cancelarDescargaRef.current) {
            diagFase('Descarga cancelada…');
            try { setAviso('Descarga cancelada.'); } catch (_) {}
            try { if (destinoDisco) await destinoDisco.cerrar(); } catch (_) {}
            finOk = true;
            try { resolve(); } catch (_) {}
            return;
          }
          diagFase('Finalizando vídeo…');
          try { if (tGrabaDesde > 0) tGrabaMs = performance.now() - tGrabaDesde; } catch (_) {}
          // Todo con tope: si el fichero de disco se atasca, finalize() y
          // hasta cancel() pueden no resolverse nunca. Sin estos topes la
          // descarga se quedaba en "Finalizando" para siempre con el botón
          // bloqueado aunque el bucle siguiera vivo. Pase lo que pase se
          // llega a resolve() y la interfaz se libera.
          const conTope = (p, ms, etiqueta) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(etiqueta)), ms))]);
          try {
            try { g.fuente.close(); } catch (_) {}
            await conTope(g.output.finalize(), 60000, 'timeout al finalizar');
            try { destinoDisco.marcarEntregado(); } catch (_) {}
          } catch (e) {
            console.error('Error al finalizar WebCodecs', e);
            try { await conTope(g.output.cancel(), 10000, 'timeout al cancelar'); } catch (_) {}
            try { avisoPrepRef.current = 'No se pudo finalizar el vídeo; revisa el archivo guardado.'; } catch (_) {}
          }
          const t0Entrega = performance.now();
          entregaOk = true;
          try { setProgresoDescarga(100); } catch (_) {}
          try { setAviso(avisoPrepRef.current || ''); } catch (_) {}
          try { tEntregaMs = performance.now() - t0Entrega; } catch (_) {}
          finOk = true;
          try { resolve(); } catch (_) {}
        };
        const terminar = () => {
          if (terminado) return;
          terminado = true;
          stopTicks();
          try { document.removeEventListener('visibilitychange', alCambiarVisibilidad); } catch (_) {}
          if (grabWC) {
            const g = grabWC;
            grabWC = null;
            finalizarWC(g);
          } else {
            try { rec.stop(); } catch (_) {}
          }
          els.forEach(v => { try { v.pause && v.pause(); } catch (_) {} try { document.body.removeChild(v); } catch (_) {} });
          try { document.body.removeChild(canvas); } catch (_) {}
// Fallback: si rec.onstop no dispara en 3s, forzar descarga
        setTimeout(async () => {
          if (cancelarDescargaRef.current && !descargaHecha) {
            descargaHecha = true;
            try { setAviso('Descarga cancelada.'); } catch (_) {}
            finOk = true;
            try { resolve(); } catch (_) {}
            try { setDescargandoMontaje(false); } catch (_) {}
            try { setProgresoDescarga(0); } catch (_) {}
            return;
          }
          if (!descargaHecha && rec && rec.state === 'inactive') {
            if (destinoDisco) {
              // Con escritura a disco no hay nada que ensamblar: se cierra el
              // fichero y listo, sin jugarse la memoria con un Blob de 600 MB.
              try { await destinoDisco.cerrar(); } catch (_) {}
              descargaHecha = true;
              setProgresoDescarga(100);
              finOk = true;
              resolve();
              setDescargandoMontaje(false);
              setProgresoDescarga(0);
              return;
            }
            const blob = new Blob(chunks, { type: mime });
            setProgresoDescarga(100);
            if (!soloOptimizado) {
              const url = URL.createObjectURL(blob);
              const a = document.createElement('a');
              a.href = url;
              a.download = nombreArchivo;
              document.body.appendChild(a);
              a.click();
              document.body.removeChild(a);
              setTimeout(() => URL.revokeObjectURL(url), 5000);
            }
            descargaHecha = true;
            if (optimizarDespues) {
              try { await optimizarUltimoVideo({ blob, nombre: nombreArchivo, mime, ext }); } catch (_) {}
            }
            finOk = true;
            resolve();
            setDescargandoMontaje(false);
            setProgresoDescarga(0);
          }
        }, 3000);
};
if (grabWC) { faseGrabacion = 'Grabando (WebCodecs, claves cada 1,2 s)…'; diagFase(faseGrabacion); }
else {
  rec.start(250);
  faseGrabacion = 'Grabando…';
  diagFase(faseGrabacion);
}
        let enTick = false;
        let segT0Wall = 0;
        let completado = 0;
        let segVideoLista = true;
        let segSeekToken = 0;
        let lastFrameTime = performance.now();
        // Cadencia fija a 25fps, igual que captureStream(25): mezclar
        // requestVideoFrameCallback/rAF/setTimeout producía tirones.
        let tickHandle = null;
        const scheduleTick = () => {
          if (tickHandle || terminado) return;
          tickHandle = setInterval(() => { if (!terminado) tick(performance.now()); }, 1000 / 25);
        };
        const stopTicks = () => {
          if (tickHandle) { clearInterval(tickHandle); tickHandle = null; }
        };
        const ponerEnMarcha = (elx, t0) => {
          if (!elx || elx.tagName === 'IMG') return;
          try { elx.currentTime = Math.max(0, t0 || 0); } catch (_) {}
          try { elx.play().catch(() => {}); } catch (_) {}
        };
        const detener = (elx) => {
          if (!elx || elx.tagName !== 'IMG') return;
          try { elx.ontimeupdate = null; } catch (_) {}
          try { elx.pause(); } catch (_) {}
        };
        // Elemento único reutilizado como elB de TODAS las transiciones (ver
        // prepararSegmentos): solo hay una transición en pantalla a la vez.
        // Se crea al arrancar la primera y se re-posiciona en cada una. Vive
        // hasta el final (no entra en ultimoUso) y la limpieza general lo
        // quita por estar en 'els'.
        let scratchTransicion = null;
        let scratchSrc = null;
        const asegurarElB = (seg) => {
          try {
            if (!seg || !seg.kind || !seg.bSrc) return;
            if (!scratchTransicion) {
              const sc = document.createElement('video');
              sc.muted = true; sc.playsInline = true; sc.preload = 'metadata';
              sc.style.cssText = 'position:fixed;opacity:0.01;pointerEvents:none;width:1px;height:1px;left:0;top:0;';
              document.body.appendChild(sc);
              els.push(sc);
              scratchTransicion = sc;
            }
            const sc = scratchTransicion;
            const ir = () => {
              try { sc.currentTime = Math.max(0, seg.bDesde || 0); } catch (_) {}
              try { sc.play().catch(() => {}); } catch (_) {}
            };
            if (scratchSrc !== seg.bSrc) {
              // Fuente distinta: hay que esperar metadatos o el seek falla en
              // silencio y reproduce desde 0 (frames del inicio entre cortes).
              scratchSrc = seg.bSrc;
              let hecho = false;
              const irUna = () => { if (hecho) return; hecho = true; ir(); };
              try { sc.pause(); } catch (_) {}
              try { sc.onloadedmetadata = irUna; } catch (_) {}
              try { sc.src = seg.bSrc; } catch (_) { irUna(); return; }
              setTimeout(irUna, 2500);
            } else {
              ir();
            }
            seg.elB = sc;
          } catch (_) {}
        };
        // Ventana deslizante: los elementos cuyo último uso ya pasó se sacan
        // del DOM y se purgan sus búferes. Solo toca elementos creados aquí
        // (los de 'els'): el vídeo base preargado, si lo hay, es del
        // llamante y no se mete en 'els' a propósito.
        const liberarUsados = () => {
          try {
            if (!ultimoUso || !ultimoUso.size) return;
            for (const [elx, idxUlt] of ultimoUso) {
              if (idxUlt < currentSeg) {
                ultimoUso.delete(elx);
                if (elx && elx.tagName !== 'IMG' && els.includes(elx)) {
                  try { elx.pause(); } catch (_) {}
                  try { elx.removeAttribute('src'); } catch (_) {}
                  try { elx.load(); } catch (_) {}
                  try { elx.parentNode && elx.parentNode.removeChild(elx); } catch (_) {}
                }
              }
            }
          } catch (_) {}
        };
        // readyState 2 = HAVE_CURRENT_DATA: el elemento ya tiene un fotograma
        // decodificado en la posicion actual y se puede dibujar de verdad.
        const hayFotograma = (elx) => { try { return !!elx && elx.readyState >= 2; } catch (_) { return false; } };
        const posContenido = (seg) => {
          const segDur = Math.max(0, seg.hasta - seg.desde);
          if (seg.kind || seg.esAnim || seg.tipo === 'imagen') {
            return Math.min(Math.max(0, (Date.now() - segT0Wall) / 1000), segDur);
          }
          try {
            const p = seg.el.currentTime - seg.desde;
            if (Number.isFinite(p)) return Math.min(Math.max(0, p), segDur);
          } catch (_) {}
          return Math.min(Math.max(0, (Date.now() - segT0Wall) / 1000), segDur);
        };
        const tick = async () => {
          if (terminado || enTick) return;
          // Pestaña oculta: no se avanza nada (la grabación está en pausa).
          if (pausadoPorOculto) return;
          try { if (document.hidden) return; } catch (_) {}
          enTick = true;
          try {
            if (cancelarDescargaRef.current) { try { terminar(); } catch (_) {} return; }
            if (currentSeg >= segsOk.length) { terminar(); return; }
            const seg = segsOk[currentSeg];
            const esImagen = seg.tipo === 'imagen';
            const segDur = Math.max(0.1, seg.hasta - seg.desde);
            const now = performance.now();
            const dt = (now - lastFrameTime) / 1000;
            lastFrameTime = now;
            const dtC = Math.min(Math.max(dt, 0), 0.5); // recorta saltos tras pausas sin arrastrar con ticks lentos
            if (segElapsed === 0) {
              segT0Wall = Date.now();
              if (seg.kind) {
                asegurarElB(seg);
                ponerEnMarcha(seg.elA, seg.aDesde);
                ponerEnMarcha(seg.elB, seg.bDesde);
                segVideoLista = true;
              } else if (esImagen || seg.esAnim) {
                if (!esImagen) ponerEnMarcha(seg.el, seg.desde);
                // Para la animacion la disponibilidad se comprueba al dibujar, en
                // cada tick. Si se decidiera aqui, un solo tick malo dejaria el
                // tramo entero sin dibujar y se veria el base congelado.
                segVideoLista = true;
              } else {
                const elx = seg.el;
                let necesita = false;
                try { necesita = !!elx && elx.tagName !== 'IMG' && Number.isFinite(elx.currentTime) && Math.abs(elx.currentTime - seg.desde) > 0.08; } catch (_) { necesita = false; }
                ponerEnMarcha(seg.el, seg.desde);
                segVideoLista = !necesita;
                if (necesita && elx) {
                  const tk = ++segSeekToken;
                  try { elx.addEventListener('seeked', () => { if (tk === segSeekToken) segVideoLista = true; }, { once: true }); } catch (_) { segVideoLista = true; }
                }
              }
              segElapsed = dtC;
            } else {
              segElapsed += dtC;
            }
            if (seg.kind) {
              const t = Math.min(segElapsed / segDur, 1);
              ctx.clearRect(0, 0, w, h);
              const dib = (elx, al) => {
                if (!elx) return;
                const ok = elx.tagName === 'IMG' ? elx.complete : elx.readyState >= 2;
                if (!ok) return;
                ctx.globalAlpha = Math.max(0, Math.min(1, al));
                try { ctx.drawImage(elx, 0, 0, w, h); } catch (_) {}
              };
              if (seg.kind === 'negro') {
                ctx.globalAlpha = 1;
                ctx.fillStyle = '#000000';
                ctx.fillRect(0, 0, w, h);
                if (t < 0.5) dib(seg.elA, 1 - t * 2);
                else dib(seg.elB, (t - 0.5) * 2);
              } else if (seg.kind === 'flash') {
                dib(t < 0.5 ? seg.elA : seg.elB, 1);
                ctx.globalAlpha = Math.max(0, Math.min(1, 1 - Math.abs(2 * t - 1)));
                ctx.fillStyle = '#ffffff';
                ctx.fillRect(0, 0, w, h);
              } else if (seg.kind === 'slide-left') {
                ctx.globalAlpha = 1;
                try { ctx.drawImage(seg.elA, -w * t, 0, w, h); } catch (_) {}
                try { ctx.drawImage(seg.elB, w * (1 - t), 0, w, h); } catch (_) {}
              } else if (seg.kind === 'slide-right') {
                ctx.globalAlpha = 1;
                try { ctx.drawImage(seg.elA, w * t, 0, w, h); } catch (_) {}
                try { ctx.drawImage(seg.elB, -w * (1 - t), 0, w, h); } catch (_) {}
              } else if (seg.kind === 'zoom-in') {
                ctx.globalAlpha = 1;
                dib(seg.elA, 1 - t);
                const s = 0.5 + t * 0.5;
                const ox = w * (1 - s) / 2;
                const oy = h * (1 - s) / 2;
                try { ctx.drawImage(seg.elB, ox, oy, w * s, h * s); } catch (_) {}
              } else if (seg.kind === 'wipe') {
                ctx.globalAlpha = 1;
                try { ctx.drawImage(seg.elA, 0, 0, w, h); } catch (_) {}
                ctx.save();
                ctx.beginPath();
                ctx.rect(0, 0, w * t, h);
                ctx.clip();
                try { ctx.drawImage(seg.elB, 0, 0, w, h); } catch (_) {}
                ctx.restore();
              } else {
                ctx.globalAlpha = 1;
                dib(seg.elA, 1 - t);
                dib(seg.elB, t);
              }
              ctx.globalAlpha = 1;
              // La transición acaba por reloj o por pared: con ticks lentos o
              // pestaña oculta el reloj interno se puede quedar atrás.
              const pasadoSeg = (Date.now() - segT0Wall) / 1000;
              if (segElapsed >= segDur || pasadoSeg >= segDur + 2) {
                const vistos = new Set();
                for (const elx of [seg.elA, seg.elB]) {
                  if (elx && elx.tagName !== 'IMG' && !vistos.has(elx)) {
                    vistos.add(elx);
                    detener(elx);
                  }
                }
                completado += segDur;
                currentSeg++; segElapsed = 0;
                liberarUsados();
              }
            } else {
              if (segVideoLista) {
                // Vídeo de animación que no arranca: recarga y reintenta un
                // par de veces a mitad de segmento. Mientras tanto se pinta
                // el dibujo de respaldo (o queda el último frame).
                if (seg.esAnim && seg.el && !seg.vioVideo && seg.el.readyState < 2 && seg.el.currentTime < 0.1) {
                  if (seg.reintentos == null) seg.reintentos = 0;
                  if (segElapsed > (seg.reintentos + 1) * 1.2 && seg.reintentos < 3) {
                    seg.reintentos++;
                    try { seg.el.load(); const pp = seg.el.play(); if (pp && pp.catch) pp.catch(() => {}); } catch (_) {}
                  }
                }
                if (seg.esAnim && seg.fbImg) {
                  // El vídeo manda mientras dé frames; si aún no está listo se
                  // pinta ya el dibujo de respaldo (nunca frames viejos).
                  let okVideo = false;
                  try {
                    if (seg.el && seg.el.readyState >= 2) {
                      ctx.drawImage(seg.el, 0, 0, w, h);
                      okVideo = true;
                      try { if (seg.el.currentTime > 0.04) seg.vioVideo = true; } catch (_) {}
                    }
                  } catch (_) { okVideo = false; }
                  if (!okVideo && !seg.vioVideo) {
                    try { ctx.drawImage(seg.fbImg, 0, 0, w, h); } catch (_) {}
                  }
                } else {
                  try { ctx.drawImage(seg.el, 0, 0, w, h); } catch (_) {}
                }
              }
              if (seg.nombre) {
                try {
                  ctx.font = '800 32px Inter, sans-serif';
                  ctx.textAlign = 'center';
                  ctx.textBaseline = 'middle';
                  ctx.fillStyle = 'rgba(0,0,0,0.65)';
                  ctx.fillRect(0, 0, w, 52);
                  ctx.fillStyle = '#facc15';
                  ctx.fillText(seg.nombre, w / 2, 26);
                } catch (_) {}
              }
              let fin = false;
              if (seg.esAnim || esImagen) {
                fin = segElapsed >= segDur;
              } else {
                // El reloj es el que manda. Antes el segmento solo acababa
                // cuando el video de origen llegaba a su final, y si se quedaba
                // cargando (fichero grande, cortes con saltos) se esperaban
                // hasta 3 s de mas POR SEGMENTO. Como la grabacion va por reloj,
                // el corte tiene que hacerse cuando toca, no cuando el origen
                // llegue: asi el tiempo total es la duracion del montaje.
                const pasado = (Date.now() - segT0Wall) / 1000;
                if (seg.esperarBase) {
                  // Tramo justo anterior a una animacion: manda el origen, no el
                  // reloj. Hay que esperar a que el base llegue realmente a 'hasta',
                  // porque si se queda corto el corte congela un fotograma que no
                  // es el que se estaba viendo y al entrar la animacion se nota el
                  // salto. El tope de 4 s evita que se cuelgue si el origen se
                  // atasca; solo afecta a estos tramos, no a todos.
                  try { fin = seg.el.currentTime >= seg.hasta - 0.03; } catch (_) { fin = pasado >= segDur - 0.02; }
                  if (!fin && pasado > segDur + 4) fin = true;
                } else if (pasado >= segDur - 0.02) {
                  fin = true;
                } else {
                  try { fin = seg.el.currentTime >= seg.hasta; } catch (_) { fin = false; }
                }
              }
              if (fin) {
                if (!esImagen) detener(seg.el);
                completado += segDur;
                currentSeg++; segElapsed = 0;
                liberarUsados();
              }
            }
            // Vía WebCodecs: el fotograma ya dibujado va al codificador con
            // clave cada 1,2 s. SIN await: esperar al codificador/disco en
            // cada tick arrastraba el bucle (dt recortado) y la grabación se
            // alargaba hasta el cierre forzoso. Solo va uno en vuelo: si el
            // anterior no ha terminado se salta el fotograma (congelado).
            if (grabWC) {
              try {
                if (!grabWC.ocupado) {
                  grabWC.ocupado = true;
                  alimentarWC(grabWC).catch((e) => {
                    grabWC.fallos = (grabWC.fallos || 0) + 1;
                    if (grabWC.fallos > 10 && !terminado) {
                      try { setAviso('El codificador falló; se cierra con lo grabado.'); } catch (_) {}
                      try { terminar(); } catch (_) {}
                    }
                  }).finally(() => { try { grabWC.ocupado = false; } catch (_) {} });
                }
              } catch (_) {}
            }
            const prog = Math.min(99, Math.round(((completado + (currentSeg < segsOk.length ? posContenido(segsOk[currentSeg]) : 0)) / Math.max(0.1, totalDur)) * 100));
            if (prog !== lastProgRef.current) { lastProgRef.current = prog; setProgresoDescarga(prog); }
            scheduleTick();
          } finally {
            enTick = false;
          }
};
        // Perro guardián: los segmentos acaban por reloj, así que si pasado
        // el total + margen sigue grabando es que algo se ha atascado
        // (pestaña en segundo plano, codificador parado). Se fuerza el cierre
        // para no dejar el botón pillado; sale parcial con aviso. El margen
        // crece con la duración: en máquinas lentas el bucle va bajo 25 fps.
        const margenMs = Number.isFinite(totalDur) && totalDur > 0 ? totalDur * 1000 + Math.max(60000, totalDur * 250) : 180000;
        const forzarCierre = () => {
          if (!terminado) {
            cierreForzoso = true;
            try { terminar(); } catch (_) {}
          }
        };
        let watchdogId = null;
        try { watchdogId = setTimeout(forzarCierre, margenMs); } catch (_) {}
        // Pestaña oculta: los temporizadores se congelan y la grabación no
        // avanza; sin esto el vigilante la mataba igual. Se pausa (MediaRecorder
        // o dejando de alimentar WebCodecs) y al volver se sigue donde estaba,
        // con el vigilante rearmado sin contar el tiempo oculto.
        let ocultoDesde = 0;
        let tiempoOcultoMs = 0;
        let pausadoPorOculto = false;
        const alCambiarVisibilidad = () => {
          try {
            if (document.hidden) {
              if (terminado) return;
              ocultoDesde = Date.now();
              pausadoPorOculto = true;
              try { if (rec && rec.state === 'recording') rec.pause(); } catch (_) {}
              diagFase('En pausa (pestaña oculta)…');
            } else {
              if (!ocultoDesde) return;
              const fueraMs = Date.now() - ocultoDesde;
              ocultoDesde = 0;
              tiempoOcultoMs += fueraMs;
              try { segT0Wall += fueraMs; } catch (_) {}
              try { lastFrameTime = performance.now(); } catch (_) {}
              if (grabWC) { try { grabWC.t0 += fueraMs; } catch (_) {} }
              try { if (rec && rec.state === 'paused') rec.resume(); } catch (_) {}
              pausadoPorOculto = false;
              diagFase(faseGrabacion);
              try {
                if (watchdogId) clearTimeout(watchdogId);
                const transcurrido = Date.now() - tGrabStartWall - tiempoOcultoMs;
                watchdogId = setTimeout(forzarCierre, Math.max(15000, margenMs - transcurrido));
              } catch (_) {}
            }
          } catch (_) {}
        };
        try { document.addEventListener('visibilitychange', alCambiarVisibilidad); } catch (_) {};
        // Escalado final: si ni onstop ni el fallback han resuelto (todo va
        // con topes, pero el codificador puede quedarse en un estado raro),
        // se cierra a la fuerza con lo grabado. Mejor parcial con aviso que
        // el botón pillado para siempre.
        try {
          setTimeout(() => {
            if (finOk) return;
            // En pausa por pestaña oculta no se fuerza nada: al volver, el
            // vigilante rearmado decide con el presupuesto correcto.
            if (pausadoPorOculto) return;
            if (cancelarDescargaRef.current) {
              try { setAviso('Descarga cancelada.'); } catch (_) {}
              finOk = true;
              try { resolve(); } catch (_) {}
              try { setDescargandoMontaje(false); } catch (_) {}
              try { setProgresoDescarga(0); } catch (_) {}
              return;
            }
            try { stopTicks(); } catch (_) {}
            try { if (rec && rec.state !== 'inactive') rec.stop(); } catch (_) {}
            try { els.forEach(v => { try { v.pause && v.pause(); } catch (_) {} try { v.parentNode && v.parentNode.removeChild(v); } catch (_) {} }); } catch (_) {}
            try { if (canvas && canvas.parentNode) canvas.parentNode.removeChild(canvas); } catch (_) {}
            try {
              if (!destinoDisco && !soloOptimizado && chunks.length) {
                const blob = new Blob(chunks, { type: mime });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = nombreArchivo;
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
                setTimeout(() => URL.revokeObjectURL(url), 5000);
              }
            } catch (_) {}
            finOk = true;
            try { resolve(); } catch (_) {}
            try { setDescargandoMontaje(false); } catch (_) {}
            try { setProgresoDescarga(0); } catch (_) {}
          }, margenMs + 60000);
        } catch (_) {}
        scheduleTick();
      });
    } catch (e) {
      console.error('Error al descargar líneas', e);
      setAviso('No se pudo descargar: ' + ((e && e.message) || e));
      try { els.forEach(v => { try { document.body.removeChild(v); } catch (_) {} }); } catch (_) {}
      try { if (canvas && canvas.parentNode) document.body.removeChild(canvas); } catch (_) {}
    } finally {
      // Tiempo real de la grabacion frente a la duracion del montaje. Si el
      // segundo es mucho mayor, el origen se para por el camino y ahi es donde
      // se va el tiempo. El trim del servidor y el reindexado pasan despues, en
      // rec.onstop, asi que el total de la descarga es mayor. Se desglosa por
      // fases para saber que parte tarda.
      if (tGrabaDesde > 0 && totalDur > 0.5) {
        const real = (performance.now() - tGrabaDesde) / 1000;
        const f = totalDur / real;
        diag.grabacionMs = Math.round(real * 1000);
        // Tamano de verdad del fichero y bitrate real: lo pedido no siempre es
        // lo entregado, y saber cuanto entrega el navegador explica el pixeleo.
        const bytes = bytesGrabados;
        const mbps = bytes > 0 && real > 0 ? ((bytes * 8) / real / 1e6) : 0;
        const s1 = (ms) => (Number.isFinite(ms) && ms > 0 ? (ms / 1000).toFixed(1) + ' s' : null);
        const fases = [];
        if (tPrepDesde > 0) fases.push('preparación ' + s1(tGrabaDesde - tPrepDesde));
        if (tGrabaMs > 0) fases.push('grabación ' + s1(tGrabaMs));
        if (tTrimMs > 0) fases.push('recorte servidor ' + s1(tTrimMs));
        if (tEntregaMs > 0) fases.push('entrega ' + s1(tEntregaMs));
        setInformeDescarga(
          'Montaje de ' + formatoTiempo(totalDur) + ' en ' + formatoTiempo(real) + ' reales'
          + (motivoViaRapida.current ? ' | VIA RAPIDA NO USADA: ' + motivoViaRapida.current : '')
        );
      }
      try { setDescargandoMontaje(false); } catch (_) {}
      try { setOptimaEnDosFases(false); } catch (_) {}
      if (!entregaOk) { try { setProgresoDescarga(0); } catch (_) {} }
      diagParar();
    }
  };

  // Descarga desde la hoja Montaje. Va por la grabacion en tiempo real y sin

  // la pasada de ffmpeg: el original se graba a 16 Mbps, asi que re-codificarlo
  // a VP9 de 8 Mbps empeoraba el archivo y ademas costaba una vuelta completa
  // de codificacion. Esa pasada era ademas la que reventaba la pestana con
  // los montajes largos por falta de memoria en el core de 32 bits.
  //
  // Se descarto la exportacion con WebCodecs: cronometro 0.6x, es decir mas
  // lenta que la grabacion normal, porque buscar frame a frame obliga al
  // navegador a decodificar 30-60 frames por cada frame de salida.
  // Reindexa el video para que se pueda saltar bien: recodifica con un fotograma
  // clave cada segundo (-g 30) y, en MP4, con el indice al principio.
  //
  // Es la unica forma de arreglarlo, y conviene dejar por que escrito. Un
  // reempaquetado con -c copy NO sirve: la densidad de claves no se puede tocar
  // sin codificar, porque no se pueden insertar claves en un video ya codificado.
  // Medido en este navegador:
  //  - el MP4 que graba MediaRecorder sale con el indice (moov) YA al principio,
  //    en el byte 40 de 9,7 MB, asi que el contenedor no es el problema. Y un
  //    remux sin +faststart lo empeora: mueve el moov al final del fichero.
  //  - el problema son las claves: solo 3 en 10 s, una cada ~3,3 s. Al avanzar
  //    rapido el reproductor tiene que decodificar hasta 3,3 s de 720p desde la
  //    ultima clave; el que no llega a tiempo enseña cuadro a medio decodificar,
  //    que es el pixelado. Con -g 30 hay tres veces mas claves.
  //
  // No se pierde calidad, que era el motivo de que el archivo empeorara cuando
  // esto existia: el original se graba a 16 Mbps, aqui se respeta ese bitrate en
  // WebM y en H.264 se usa CRF 20, que ademas es mucho mas rapido que VP9.
  // El core sigue siendo de 32 bits, asi que hay tope de tamano: por encima se
  // devuelve null y se entrega el crudo, que siempre se puede reproducir.
  const reindexarParaSalto = async (blob, ext, mime) => {
    if (!blob || !isFFmpegSupported() || optimizando) return null;
    if (Math.round((blob.size || 0) / 1048576) > LIMITE_OPT_MB) return null;
    setOptimizando(true);
    setProgresoOpt(0);
    let ffmpeg = null;
    let logHandler = null;
    try {
      ffmpeg = await loadFFmpeg();
      try { setProgresoOpt(1); } catch (_) {}
      const dur = await new Promise((res) => {
        let done = false;
        const fin = (v) => { if (done) return; done = true; res(v); };
        try {
          const url = URL.createObjectURL(blob);
          const v = document.createElement('video');
          v.muted = true; v.preload = 'metadata';
          v.onloadedmetadata = () => { const d = v.duration; try { URL.revokeObjectURL(url); } catch (_) {} fin(Number.isFinite(d) && d > 0 ? d : 0); };
          v.onerror = () => { try { URL.revokeObjectURL(url); } catch (_) {} fin(0); };
          v.src = url;
          setTimeout(() => fin(0), 5000);
        } catch (_) { fin(0); }
      });
      logHandler = ({ message }) => {
        try {
          const m = String(message || '').match(/time=(\d+):(\d+):([\d.]+)/);
          if (m && dur > 0) {
            const s = (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]);
            setProgresoOpt(Math.min(99, Math.round((s / dur) * 100)));
          }
        } catch (_) {}
      };
      try { ffmpeg.on('log', logHandler); } catch (_) {}
      const inName = `ri_in.${ext}`;
      const outName = `ri_out.${ext}`;
      await ffmpeg.writeFile(inName, new Uint8Array(await fetchFile(blob)));
      setProgresoOpt(2);
      if (ext === 'mp4') {
        await ffmpeg.exec(['-i', inName, '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-g', '30', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-an', outName]);
      } else {
        await ffmpeg.exec(['-i', inName, '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '16M', '-g', '30', '-pix_fmt', 'yuv420p', '-an', outName]);
      }
      const data = await ffmpeg.readFile(outName);
      try { await ffmpeg.deleteFile(inName); } catch (_) {}
      try { await ffmpeg.deleteFile(outName); } catch (_) {}
      if (!data || !data.length) return null;
      setProgresoOpt(100);
      return new Blob([data.buffer], { type: mime || (ext === 'mp4' ? 'video/mp4' : 'video/webm') });
    } catch (e) {
      console.warn('No se pudo reindexar el vídeo, se entrega el crudo', e);
      return null;
    } finally {
      if (ffmpeg && logHandler) { try { ffmpeg.off('log', logHandler); } catch (_) {} }
      setOptimizando(false);
      setTimeout(() => setProgresoOpt(0), 1200);
    }
  };

  const descargarDesdeMontaje = async (lineas, nombre, basePreargada = null, destinoDisco = null) => {
    // Primero la vía rápida (ffmpeg en el servidor). Si el servidor no está,
    // el plan no encaja o algo falla, se sigue con la grabación por canvas de
    // siempre: nunca se pierde la descarga.
    try {
      if (await descargarDesdeServidor(lineas, nombre, destinoDisco)) return;
    } catch (_) {}
    if (cancelarDescargaRef.current) { try { setAviso('Descarga cancelada.'); } catch (_) {} return; }
    await descargarLineas(lineas, nombre, false, false, basePreargada, true, destinoDisco);
  };

  // El core que usamos es el single-threaded de ffmpeg.wasm (WASM de 32 bits) y
  // cada entrada se copia dos veces en memoria: primero FileReader y luego
  // writeFile. A partir de este tamano la lectura suele reventar con
  // "File could not be read! Code=-1" y se pierde el trabajo entero, asi que
  // para archivos grandes se entrega el crudo en vez de esperar y fallar.
  const LIMITE_OPT_MB = 300;

  const descargarBlob = (blob, nombre) => {
    try {
      if (!blob) return false;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = nombre || 'video';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      return true;
    } catch (_) {
      return false;
    }
  };

  const optimizarUltimoVideo = async (item) => {
    if (!item || optimizando) return;
    if (!item.blob) { setAviso('No hay vídeo que optimizar'); return; }
    if (!isFFmpegSupported()) { setAviso('Este navegador no soporta optimización'); return; }
    const base = String(item.nombre || 'video').replace(/\.[^.]+$/, '');
    const tamMB = Math.round((item.blob.size || 0) / 1048576);
    if (tamMB > LIMITE_OPT_MB) {
      if (descargarBlob(item.blob, item.nombre)) {
        setAviso('Vídeo de ' + tamMB + ' MB: demasiado grande para optimizar, se descarga sin optimizar');
      } else {
        setAviso('No se pudo descargar el vídeo');
      }
      return;
    }
    setOptimizando(true);
    setProgresoOpt(0);
    let ffmpeg = null;
    let logHandler = null;
    let descargado = false;
    try {
      ffmpeg = await loadFFmpeg();
      const dur = await new Promise((res) => {
        let done = false;
        const fin = (v) => { if (done) return; done = true; res(v); };
        try {
          const url = URL.createObjectURL(item.blob);
          const v = document.createElement('video');
          v.muted = true; v.preload = 'metadata';
          v.onloadedmetadata = () => { const d = v.duration; try { URL.revokeObjectURL(url); } catch (_) {} fin(Number.isFinite(d) && d > 0 ? d : 0); };
          v.onerror = () => { try { URL.revokeObjectURL(url); } catch (_) {} fin(0); };
          v.src = url;
          setTimeout(() => fin(0), 5000);
        } catch (_) { fin(0); }
      });
      logHandler = ({ message }) => {
        try {
          const m = String(message || '').match(/time=(\d+):(\d+):([\d.]+)/);
          if (m && dur > 0) {
            const s = (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]);
            setProgresoOpt(Math.min(99, Math.round((s / dur) * 100)));
          }
        } catch (_) {}
      };
      try { ffmpeg.on('log', logHandler); } catch (_) {}
      const inName = `opt_in.${item.ext}`;
      const outName = `opt_out.${item.ext}`;
      await ffmpeg.writeFile(inName, new Uint8Array(await fetchFile(item.blob)));
      setProgresoOpt(2);
      if (item.ext === 'mp4') {
        await ffmpeg.exec(['-i', inName, '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', '-g', '30', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-an', outName]);
      } else {
        await ffmpeg.exec(['-i', inName, '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '8M', '-g', '30', '-pix_fmt', 'yuv420p', '-an', outName]);
      }
      const data = await ffmpeg.readFile(outName);
      try { await ffmpeg.deleteFile(inName); } catch (_) {}
      try { await ffmpeg.deleteFile(outName); } catch (_) {}
      const outBlob = new Blob([data.buffer], { type: item.mime });
      descargado = descargarBlob(outBlob, `${base}_opt.${item.ext}`);
      setProgresoOpt(100);
      // Sin aviso modal de 'Vídeo optimizado': el navegador ya confirma la
      // descarga y el modal tapaba la pantalla al terminar.
      try { setAviso(''); } catch (_) {}
    } catch (e) {
      console.error('Error al optimizar', e);
      // El crudo no se tira nunca. Si ffmpeg falla, se entrega el original tal
      // cual: esperar un rato largo y quedarse sin archivo es lo peor de todo.
      if (!descargado) descargarBlob(item.blob, item.nombre);
      setAviso('No se pudo optimizar, se descarga el vídeo original');
    } finally {
      if (ffmpeg && logHandler) { try { ffmpeg.off('log', logHandler); } catch (_) {} }
      setOptimizando(false);
      setTimeout(() => setProgresoOpt(0), 1500);
    }
  };

  const descargarLineasFFmpeg = async (lineas, nombreCustom) => {
    const validas = (lineas || []).filter(l => l && (l.imagenUrl || l.videoUrl || (l.inicio != null && l.fin != null) || l.tipo === 'transicion'));
    if (!validas.length) { setAviso('Marca el cuadrado de la fila para descargar'); return; }
    const baseSrc = cortesVideoUrl || videoUrlCortes || videoUrl;
    if (!baseSrc && validas.some(l => l.inicio != null && l.fin != null)) { setAviso('Carga primero un vídeo para descargar'); return; }
    if (!isFFmpegSupported()) { return descargarLineas(lineas, nombreCustom); }
    const { ext } = mimeDescarga();
    const nombreBase = nombreCustom || (videosBD.length > 0 && videosBD[0].nombre ? videosBD[0].nombre.replace(/\.[^.]+$/, '') : null) || (archivoCortes && archivoCortes.name ? String(archivoCortes.name).replace(/\.[^.]+$/, '') : null) || (archivo && archivo.name ? String(archivo.name).replace(/\.[^.]+$/, '') : null) || 'montaje';
    const nombreArchivo = `${nombreBase}.${ext}`;
    const tieneAnimaciones = validas.some(l => {
      if (!l || l.inicio == null || l.fin == null) return false;
      return (capturas || []).some(c => c && c.videoUrl && c.tiempo != null && c.tiempo >= l.inicio && c.tiempo <= l.fin);
    });
    const tieneTransiciones = validas.some(l => l && l.tipo === 'transicion');
    const tieneImagenes = validas.some(l => l && l.tipo === 'imagen' && l.imagenUrl);
    const tieneVideosExternos = validas.some(l => l && l.videoUrl);
    const esTrimsimple = validas.length === 1 && !tieneAnimaciones && !tieneTransiciones && !tieneImagenes && !tieneVideosExternos && baseSrc;
    const todosTrimsSimple = !tieneAnimaciones && !tieneTransiciones && !tieneImagenes && !tieneVideosExternos && baseSrc && validas.every(l => l.inicio != null && l.fin != null);
    if (todosTrimsSimple) {
      const ffmpeg = await loadFFmpeg();
      const resp = await fetch(baseSrc);
      const videoBlob = await resp.blob();
      const inputName = `input.${ext === 'mp4' ? 'mp4' : 'webm'}`;
      await ffmpeg.writeFile(inputName, new Uint8Array(await fetchFile(videoBlob)));
      let count = 0;
      for (const linea of validas) {
        if (linea.inicio == null || linea.fin == null) continue;
        count++;
        setDescargandoMontaje(true);
        setProgresoDescarga(Math.round((count / validas.length) * 100));
        try {
          const ini = Math.max(0, linea.inicio);
          const fin = Math.max(ini + 0.5, linea.fin);
          const dur = fin - ini;
          const outName = `out_${count}.${ext}`;
          await ffmpeg.exec([
            '-ss', String(ini),
            '-i', inputName,
            '-t', String(dur),
            '-c', 'copy',
            '-an',
            '-avoid_negative_ts', 'make_zero',
            outName
          ]);
          const data = await ffmpeg.readFile(outName);
          try { await ffmpeg.deleteFile(outName); } catch (_) {}
          const finalBlob = new Blob([data.buffer], { type: ext === 'mp4' ? 'video/mp4' : 'video/webm' });
          const url = URL.createObjectURL(finalBlob);
          const a = document.createElement('a');
          a.href = url;
          const n = linea.concepto || linea.nombre || `clip_${count}`;
            a.download = `${n.replace(/[^\w\-]+/gi, '_')}.${ext}`;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            await new Promise(r => setTimeout(r, 800));
            URL.revokeObjectURL(url);
        } catch (e) {
          console.error(`Error en clip ${count}:`, e);
        }
      }
      try { await ffmpeg.deleteFile(inputName); } catch (_) {}
      setDescargandoMontaje(false);
      setProgresoDescarga(0);
      return;
    }
    if (esTrimsimple) {
      const linea = validas[0];
      if (linea.inicio != null && linea.fin != null) {
        setDescargandoMontaje(true);
        setProgresoDescarga(10);
        try {
          const ffmpeg = await loadFFmpeg();
          const resp = await fetch(baseSrc);
          const videoBlob = await resp.blob();
          setProgresoDescarga(30);
          const inputName = `input.${ext === 'mp4' ? 'mp4' : 'webm'}`;
          const outputName = `output.${ext}`;
          await ffmpeg.writeFile(inputName, new Uint8Array(await fetchFile(videoBlob)));
          setProgresoDescarga(50);
          const ini = Math.max(0, linea.inicio);
          const fin = Math.max(ini + 0.5, linea.fin);
          const dur = fin - ini;
          await ffmpeg.exec([
            '-ss', String(ini),
            '-i', inputName,
            '-t', String(dur),
            '-c', 'copy',
            '-an',
            '-avoid_negative_ts', 'make_zero',
            outputName
          ]);
          setProgresoDescarga(80);
          const data = await ffmpeg.readFile(outputName);
          try { await ffmpeg.deleteFile(inputName); } catch (_) {}
          try { await ffmpeg.deleteFile(outputName); } catch (_) {}
          const finalBlob = new Blob([data.buffer], { type: ext === 'mp4' ? 'video/mp4' : 'video/webm' });
          const url = URL.createObjectURL(finalBlob);
          const a = document.createElement('a');
          a.href = url;
          a.download = nombreArchivo;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          setTimeout(() => URL.revokeObjectURL(url), 5000);
          setProgresoDescarga(100);
          return;
        } catch (e) {
          console.error('Error en trim rápido:', e);
          setAviso('Error en trim rápido, intentando método FFmpeg frame...');
        }
      }
    }
    setDescargandoMontaje(true);
    setProgresoDescarga(0);
    let canvas = null;
    const els = [];
    try {
      const ffmpeg = await loadFFmpeg();
      const w = 1280;
      const h = 720;
      canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      canvas.style.cssText = 'position:fixed;bottom:0;right:0;width:1px;height:1px;opacity:0.01;z-index:99999;';
      document.body.appendChild(canvas);
      const ctx = canvas.getContext('2d');
      const mkVid = async (src) => {
        const vid = document.createElement('video');
        vid.muted = true; vid.playsInline = true; vid.preload = 'auto'; vid.src = src;
        vid.style.cssText = 'position:fixed;opacity:0.01;pointerEvents:none;width:1px;height:1px;left:0;top:0;';
        document.body.appendChild(vid);
        els.push(vid);
        await new Promise((res) => { vid.onloadedmetadata = res; vid.onerror = res; });
        return vid;
      };
      const mkImg = async (u) => {
        const im = document.createElement('img');
        im.crossOrigin = 'anonymous';
        im.style.cssText = 'position:fixed;opacity:0.01;pointerEvents:none;width:1px;height:1px;left:0;top:0;';
        document.body.appendChild(im);
        els.push(im);
        await new Promise((res) => { im.onload = res; im.onerror = res; im.src = u; });
        return im;
      };
      let base = null;
      if (baseSrc) base = await mkVid(baseSrc);
      const segs = [];
      const rangos = [];
      for (const linea of validas) {
        rangos.push([segs.length, segs.length]);
        if (linea.tipo === 'transicion') continue;
        const nombre = linea.concepto || '';
        if (linea.tipo === 'imagen' && linea.imagenUrl) {
          const im = await mkImg(linea.imagenUrl);
          segs.push({ el: im, tipo: 'imagen', desde: 0, hasta: 4, nombre });
        } else if (linea.videoUrl) {
          const v = await mkVid(linea.videoUrl);
          let d = 5;
          try { if (v.duration && Number.isFinite(v.duration)) d = v.duration; } catch (_) {}
          segs.push({ el: v, src: linea.videoUrl, desde: 0, hasta: d, nombre });
        } else if (linea.inicio != null && linea.fin != null && base) {
          const ini = Math.max(0, linea.inicio);
          const fin = Math.max(ini + 0.5, linea.fin);
          const anims = (capturas || [])
            .filter(c => c && c.videoUrl && c.tiempo != null && c.tiempo >= ini && c.tiempo <= fin)
            .map(c => ({ src: c.videoUrl, en: c.tiempo, dur: c.duracionAnim || 4 }))
            .sort((a, b) => a.en - b.en);
          let cursor = ini;
          for (const a of anims) {
            if (!(a.en > cursor && a.en < fin)) continue;
            segs.push({ el: base, src: baseSrc, desde: cursor, hasta: a.en, nombre });
            const av = await mkVid(a.src);
            segs.push({ el: av, src: a.src, desde: 0, hasta: a.dur, esAnim: true, nombre });
            cursor = a.en;
          }
          segs.push({ el: base, src: baseSrc, desde: cursor, hasta: fin, nombre });
        }
        rangos[rangos.length - 1][1] = segs.length;
      }
      const segsOk = segs.filter(s => s.hasta > s.desde);
      if (!segsOk.length) { setAviso('Nada que descargar'); return; }
      const totalDur = segsOk.reduce((s, x) => s + Math.max(0, (x.hasta ?? 0) - (x.desde ?? 0)), 0);
      const totalFrames = Math.ceil(totalDur * 30);
      const frames = [];
      const seekVideo = (el, t) => new Promise((res) => {
        if (!el || el.tagName === 'IMG') { res(); return; }
        try {
          el.onseeked = () => res();
          el.currentTime = Math.max(0, t);
          setTimeout(res, 1500);
        } catch (_) { res(); }
      });
      const playVideo = (el) => { try { el.play().catch(() => {}); } catch (_) {} };
      const pauseVideo = (el) => { try { el.pause(); } catch (_) {} };
      let globalFrame = 0;
      for (const seg of segsOk) {
        const segDur = Math.max(0, seg.hasta - seg.desde);
        const segFrames = Math.ceil(segDur * 30);
        if (seg.kind || seg.esAnim || seg.tipo === 'imagen') {
          if (seg.kind) {
            const elA = seg.elA;
            const elB = seg.elB;
            if (elA && elA.tagName !== 'IMG') { await seekVideo(elA, seg.aDesde || 0); playVideo(elA); }
            if (elB && elB.tagName !== 'IMG') { await seekVideo(elB, seg.bDesde || 0); playVideo(elB); }
          } else if (seg.esAnim) {
            if (seg.el && seg.el.tagName !== 'IMG') { await seekVideo(seg.el, seg.desde); playVideo(seg.el); }
          }
          for (let f = 0; f < segFrames; f++) {
            const t = segFrames > 0 ? f / segFrames : 0;
            ctx.clearRect(0, 0, w, h);
            if (seg.kind) {
              const elA = seg.elA;
              const elB = seg.elB;
              if (seg.kind === 'crossfade' || seg.kind === 'negro') {
                ctx.globalAlpha = 1;
                if (t < 0.5 && elA) { try { ctx.drawImage(elA, 0, 0, w, h); } catch (_) {} ctx.globalAlpha = t * 2; }
                if (t >= 0.5 && elB) { try { ctx.drawImage(elB, 0, 0, w, h); } catch (_) {} }
              } else if (seg.kind === 'flash') {
                if (t < 0.5 && elA) { try { ctx.drawImage(elA, 0, 0, w, h); } catch (_) {} }
                else if (elB) { try { ctx.drawImage(elB, 0, 0, w, h); } catch (_) {} }
                ctx.globalAlpha = Math.max(0, 1 - Math.abs(2 * t - 1));
                ctx.fillStyle = '#ffffff';
                ctx.fillRect(0, 0, w, h);
              } else {
                ctx.globalAlpha = 1 - t;
                if (elA) { try { ctx.drawImage(elA, 0, 0, w, h); } catch (_) {} }
                ctx.globalAlpha = t;
                if (elB) { try { ctx.drawImage(elB, 0, 0, w, h); } catch (_) {} }
              }
              ctx.globalAlpha = 1;
            } else if (seg.tipo === 'imagen') {
              ctx.globalAlpha = 1;
              try { ctx.drawImage(seg.el, 0, 0, w, h); } catch (_) {}
            } else {
              ctx.globalAlpha = 1;
              try { ctx.drawImage(seg.el, 0, 0, w, h); } catch (_) {}
            }
            if (seg.nombre) {
              try {
                ctx.font = '800 32px Inter, sans-serif';
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                ctx.fillStyle = 'rgba(0,0,0,0.65)';
                ctx.fillRect(0, 0, w, 52);
                ctx.fillStyle = '#facc15';
                ctx.fillText(seg.nombre, w / 2, 26);
              } catch (_) {}
            }
            const blob = await new Promise(res => canvas.toBlob(res, 'image/png'));
            frames.push(blob);
            globalFrame++;
            const prog = Math.min(99, Math.round((globalFrame / Math.max(1, totalFrames)) * 100));
            setProgresoDescarga(prog);
          }
          if (seg.kind) {
            [seg.elA, seg.elB].forEach(el => { if (el && el.tagName !== 'IMG') pauseVideo(el); });
          } else if (seg.el && seg.el.tagName !== 'IMG') {
            pauseVideo(seg.el);
          }
        } else {
          if (seg.el && seg.el.tagName !== 'IMG') {
            await seekVideo(seg.el, seg.desde);
            playVideo(seg.el);
          }
          for (let f = 0; f < segFrames; f++) {
            ctx.clearRect(0, 0, w, h);
            ctx.globalAlpha = 1;
            try { ctx.drawImage(seg.el, 0, 0, w, h); } catch (_) {}
            if (seg.nombre) {
              try {
                ctx.font = '800 32px Inter, sans-serif';
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                ctx.fillStyle = 'rgba(0,0,0,0.65)';
                ctx.fillRect(0, 0, w, 52);
                ctx.fillStyle = '#facc15';
                ctx.fillText(seg.nombre, w / 2, 26);
              } catch (_) {}
            }
            const blob = await new Promise(res => canvas.toBlob(res, 'image/png'));
            frames.push(blob);
            globalFrame++;
            const prog = Math.min(99, Math.round((globalFrame / Math.max(1, totalFrames)) * 100));
            setProgresoDescarga(prog);
          }
          if (seg.el && seg.el.tagName !== 'IMG') pauseVideo(seg.el);
        }
      }
      setProgresoDescarga(95);
      for (let i = 0; i < frames.length; i++) {
        const padded = String(i + 1).padStart(5, '0');
        await ffmpeg.writeFile(`frame_${padded}.png`, new Uint8Array(await fetchFile(frames[i])));
        if (i % 30 === 0) {
          const writeProg = 95 + Math.round((i / frames.length) * 2);
          setProgresoDescarga(writeProg);
        }
      }
      frames.length = 0;
      setProgresoDescarga(97);
      const outputName = `output.${ext}`;
      await ffmpeg.exec([
        '-framerate', '30',
        '-i', 'frame_%05d.png',
        '-c:v', ext === 'mp4' ? 'libx264' : 'libvpx-vp9',
        '-pix_fmt', 'yuv420p',
        '-b:v', '8M',
        '-an',
        outputName
      ]);
      setProgresoDescarga(99);
      const data = await ffmpeg.readFile(outputName);
      try { await ffmpeg.deleteFile(outputName); } catch (_) {}
      const finalBlob = new Blob([data.buffer], { type: ext === 'mp4' ? 'video/mp4' : 'video/webm' });
      const url = URL.createObjectURL(finalBlob);
      const a = document.createElement('a');
      a.href = url;
      a.download = nombreArchivo;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (e) {
      console.error('Error al descargar con FFmpeg', e);
      setAviso('Error con FFmpeg, intentando método clásico...');
      return descargarLineas(lineas, nombreCustom);
    } finally {
      setProgresoDescarga(100);
      setDescargandoMontaje(false);
      setProgresoDescarga(0);
      els.forEach(v => { try { v.pause && v.pause(); } catch (_) {} try { document.body.removeChild(v); } catch (_) {} });
      try { if (canvas && canvas.parentNode) document.body.removeChild(canvas); } catch (_) {}
    }
  };

  const descargarClipConAnimacion = async () => {
    const pv = previewMontaje;
    if (!pv) return false;
    const ini = Math.max(0, pv.inicio);
    const fin = Math.max(ini + 0.5, pv.fin);
    const anims = (pv.anims || []).filter(a => a && a.src && a.en > ini && a.en < fin).sort((a, b) => a.en - b.en);
    if (!anims.length) return false;
    setDescargandoMontaje(true);
    setProgresoDescarga(0);
    let canvas = null;
    let rec = null;
    const els = [];
    let totalDur = 0;
    let elapsedTotal = 0;
    try {
      const w = 1280;
      const h = 720;
      canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      canvas.style.cssText = 'position:fixed;bottom:0;right:0;width:1px;height:1px;opacity:0.01;z-index:99999;';
      document.body.appendChild(canvas);
      const ctx = canvas.getContext('2d');
      const { mime, ext } = mimeDescarga();
      rec = new MediaRecorder(canvas.captureStream(30), { mimeType: mime, videoBitsPerSecond: 10000000 });
      const chunks = [];
      rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
      const mkVid = async (src) => {
        const vid = document.createElement('video');
        vid.muted = true; vid.playsInline = true; vid.preload = 'auto'; vid.src = src;
        vid.style.cssText = 'position:fixed;opacity:0.01;pointerEvents:none;width:1px;height:1px;left:0;top:0;';
        document.body.appendChild(vid);
        els.push(vid);
        await new Promise((res) => { vid.onloadedmetadata = res; vid.onerror = res; });
        return vid;
      };
      const base = await mkVid(pv.src);
      let segs = [];
      let cursor = ini;
      for (const a of anims) {
        const dur = a.dur || 4;
        segs.push({ el: base, desde: cursor, hasta: a.en });
        const av = await mkVid(a.src);
        segs.push({ el: av, desde: 0, hasta: dur, esAnim: true });
        cursor = a.en;
        totalDur += (a.en - segs[segs.length - 2].desde) + dur;
      }
      segs.push({ el: base, desde: cursor, hasta: fin });
      totalDur += fin - cursor;
        segs = segs.filter(s => s.hasta > s.desde);
        // Pre-dibujar primer frame antes de grabar (canvas vacío = negro inicial)
        try {
          const f0 = segs[0];
          if (f0 && f0.el && f0.el.tagName !== 'IMG') {
            const target = Math.max(0, Number(f0.desde) || 0);
            try {
              if (Math.abs(f0.el.currentTime - target) > 0.05) {
                await new Promise((res) => {
                  let done = false;
                  const fin = () => { if (done) return; done = true; try { f0.el.removeEventListener('seeked', fin); } catch (_) {} res(); };
                  f0.el.addEventListener('seeked', fin, { once: true });
                  try { f0.el.currentTime = target; } catch (_) { fin(); }
                  setTimeout(fin, 900);
                });
              }
              try { await playConTope(f0.el, 8000); } catch (_) {}
            } catch (_) {}
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            try { ctx.drawImage(f0.el, 0, 0, w, h); } catch (_) {}
          }
        } catch (_) {}
        await new Promise((resolve) => {
        let terminado = false;
        let currentSeg = 0;
        let segElapsed = 0;
        rec.onstop = async () => {
          const blob = new Blob(chunks, { type: mime });
          let finalBlob = blob;
          try {
            const fd = new FormData();
            fd.append('video', blob, `clip.${ext}`);
            fd.append('trimStart', '0.2');
            fd.append('ext', ext);
            const resp = await fetchConTimeout('http://localhost:3001/api/trim-webm', { method: 'POST', body: fd }, 10000);
            if (resp && resp.ok) finalBlob = await resp.blob();
          } catch (_) {}
          const url = URL.createObjectURL(finalBlob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `${(pv.concepto || 'clip').replace(/[^\w\-áéíóúñ]+/gi, '_')}.${ext}`;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          setTimeout(() => URL.revokeObjectURL(url), 5000);
          resolve();
        };
const terminar = () => {
          if (terminado) return;
          terminado = true;
          try { rec.stop(); } catch (_) {}
          els.forEach(v => { try { v.pause && v.pause(); } catch (_) {} try { document.body.removeChild(v); } catch (_) {} });
          try { document.body.removeChild(canvas); } catch (_) {}
          // Fallback: si rec.onstop no dispara en 500ms, forzar limpieza
          setTimeout(() => {
            if (rec.state === 'inactive') {
              setDescargandoMontaje(false);
              setProgresoDescarga(0);
            }
          }, 500);
        };
        rec.start(250);
        const loop = () => {
          if (terminado) return;
          if (currentSeg >= segs.length) { terminar(); return; }
          const seg = segs[currentSeg];
          const esImagen = seg.tipo === 'imagen';
          segElapsed += 1 / 30;
          elapsedTotal += 1 / 30;
          if (segElapsed <= 1 / 30 + 0.001 && !esImagen) {
            try { seg.el.currentTime = Math.max(0, Math.min(seg.desde, (seg.el.duration || seg.desde + 1) - 0.05)); } catch (_) {}
            seg.el.play().catch(() => {});
          }
          try { ctx.drawImage(seg.el, 0, 0, w, h); } catch (_) {}
          if (pv.concepto) {
            try {
              ctx.font = '800 32px Inter, sans-serif';
              ctx.textAlign = 'center';
              ctx.textBaseline = 'middle';
              ctx.fillStyle = 'rgba(0,0,0,0.65)';
              ctx.fillRect(0, 24, w, 52);
              ctx.fillStyle = '#facc15';
              ctx.fillText(pv.concepto, w / 2, 50);
            } catch (_) {}
          }
          const segDur = seg.hasta - seg.desde;
          const ended = seg.esAnim ? (segElapsed >= segDur) : esImagen ? (segElapsed >= segDur) : (seg.el.currentTime >= seg.hasta || segElapsed >= segDur + 1);
          if (ended) { if (!esImagen) { try { seg.el.pause(); } catch (_) {} } currentSeg++; segElapsed = 0; }
          setProgresoDescarga(Math.min(99, Math.round((elapsedTotal / Math.max(0.1, totalDur)) * 100)));
          setTimeout(loop, 1000 / 30);
        };
        loop();
      });
    } catch (e) {
      console.error('Error al descargar clip con animación', e);
      setAviso('No se pudo descargar el clip: ' + ((e && e.message) || e));
      try { els.forEach(v => { try { document.body.removeChild(v); } catch (_) {} }); } catch (_) {}
      try { if (canvas && canvas.parentNode) document.body.removeChild(canvas); } catch (_) {}
    } finally {
      setDescargandoMontaje(false);
      setProgresoDescarga(0);
    }
    return true;
  };

  const descargarFragmentoLinea = async (linea) => {
    const baseSrc = cortesVideoUrl || videoUrlCortes || videoUrl;
    const imgUrls = [];
    if (linea.imagenUrl) imgUrls.push(linea.imagenUrl);
    if (linea.inicio != null && linea.fin != null) {
      for (const c of capsEditadasDeLinea(linea)) {
        if (c && c.dataUrl && !imgUrls.includes(c.dataUrl)) imgUrls.push(c.dataUrl);
      }
    }
    const tieneBase = !!baseSrc && linea.inicio != null && linea.fin != null;
    if (!tieneBase && imgUrls.length === 0) { setAviso('Carga primero un vídeo para descargar el fragmento'); return false; }
    const ini = Math.max(0, linea.inicio || 0);
    const fin = Math.max(ini + 0.5, linea.fin || ini + 0.5);
    setDescargandoMontaje(true);
    setProgresoDescarga(0);
    let canvas = null;
    let rec = null;
    const els = [];
    let totalDur = 0;
    let elapsedTotal = 0;
    try {
      const w = 1280;
      const h = 720;
      canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      canvas.style.cssText = 'position:fixed;bottom:0;right:0;width:1px;height:1px;opacity:0.01;z-index:99999;';
      document.body.appendChild(canvas);
      const ctx = canvas.getContext('2d');
      const { mime, ext } = mimeDescarga();
      rec = new MediaRecorder(canvas.captureStream(30), { mimeType: mime, videoBitsPerSecond: 10000000 });
      const chunks = [];
      rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
      const segs = [];
      for (const u of imgUrls) {
        const im = document.createElement('img');
        im.crossOrigin = 'anonymous';
        im.style.cssText = 'position:fixed;opacity:0.01;pointerEvents:none;width:1px;height:1px;left:0;top:0;';
        document.body.appendChild(im);
        els.push(im);
        await new Promise((res) => { im.onload = res; im.onerror = res; im.src = u; });
        segs.push({ el: im, tipo: 'imagen', desde: 0, hasta: 4 });
        totalDur += 4;
      }
      if (tieneBase) {
        const base = document.createElement('video');
        base.muted = true; base.playsInline = true; base.preload = 'auto'; base.src = baseSrc;
        base.style.cssText = 'position:fixed;opacity:0.01;pointerEvents:none;width:1px;height:1px;left:0;top:0;';
        document.body.appendChild(base);
        els.push(base);
        await new Promise((res) => { base.onloadedmetadata = res; base.onerror = res; });
        segs.push({ el: base, desde: ini, hasta: fin });
        totalDur += fin - ini;
      }
      // Pre-dibujar primer frame antes de grabar (canvas vacío = negro inicial)
      try {
        const f0 = segs[0];
        if (f0 && f0.el) {
          if (f0.el.tagName === 'IMG') {
            if (f0.el.complete) { try { ctx.drawImage(f0.el, 0, 0, w, h); } catch (_) {} }
          } else {
            try {
              if (Math.abs(f0.el.currentTime - ini) > 0.05) {
                await new Promise((res) => {
                  let done = false;
                  const fin = () => { if (done) return; done = true; try { f0.el.removeEventListener('seeked', fin); } catch (_) {} res(); };
                  f0.el.addEventListener('seeked', fin, { once: true });
                  try { f0.el.currentTime = ini; } catch (_) { fin(); }
                  setTimeout(fin, 900);
                });
              }
              try { await playConTope(f0.el, 8000); } catch (_) {}
            } catch (_) {}
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            try { ctx.drawImage(f0.el, 0, 0, w, h); } catch (_) {}
          }
        }
      } catch (_) {}
      await new Promise((resolve) => {
        let terminado = false;
        let currentSeg = 0;
        let segElapsed = 0;
        rec.onstop = async () => {
          const blob = new Blob(chunks, { type: mime });
          let finalBlob = blob;
          try {
            const fd = new FormData();
            fd.append('video', blob, `clip.${ext}`);
            fd.append('trimStart', '0.2');
            fd.append('ext', ext);
            const resp = await fetchConTimeout('http://localhost:3001/api/trim-webm', { method: 'POST', body: fd }, 10000);
            if (resp && resp.ok) finalBlob = await resp.blob();
          } catch (_) {}
          const url = URL.createObjectURL(finalBlob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `${(linea.concepto || 'clip').replace(/[^\w\-áéíóúñ]+/gi, '_')}.${ext}`;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          setTimeout(() => URL.revokeObjectURL(url), 5000);
          resolve();
        };
        const terminar = () => {
          if (terminado) return;
          terminado = true;
          try { rec.stop(); } catch (_) {}
          els.forEach(v => { try { v.pause && v.pause(); } catch (_) {} try { document.body.removeChild(v); } catch (_) {} });
          try { document.body.removeChild(canvas); } catch (_) {}
        };
        rec.start(250);
        const loop = () => {
          if (terminado) return;
          if (currentSeg >= segs.length) { terminar(); return; }
          const seg = segs[currentSeg];
          const esImagen = seg.tipo === 'imagen';
          segElapsed += 1 / 30;
          elapsedTotal += 1 / 30;
          if (segElapsed <= 1 / 30 + 0.001 && !esImagen) {
            try { seg.el.currentTime = Math.max(0, Math.min(seg.desde, (seg.el.duration || seg.desde + 1) - 0.05)); } catch (_) {}
            seg.el.play().catch(() => {});
          }
          try { ctx.drawImage(seg.el, 0, 0, w, h); } catch (_) {}
          if (linea.concepto) {
            try {
              ctx.font = '800 32px Inter, sans-serif';
              ctx.textAlign = 'center';
              ctx.textBaseline = 'middle';
              ctx.fillStyle = 'rgba(0,0,0,0.65)';
              ctx.fillRect(0, 24, w, 52);
              ctx.fillStyle = '#facc15';
              ctx.fillText(linea.concepto, w / 2, 50);
            } catch (_) {}
          }
          const segDur = seg.hasta - seg.desde;
          const ended = esImagen ? (segElapsed >= segDur) : (seg.el.currentTime >= seg.hasta || segElapsed >= segDur + 1);
          if (ended) { if (!esImagen) { try { seg.el.pause(); } catch (_) {} } currentSeg++; segElapsed = 0; }
          setProgresoDescarga(Math.min(99, Math.round((elapsedTotal / Math.max(0.1, totalDur)) * 100)));
          setTimeout(loop, 1000 / 30);
        };
        loop();
      });
    } catch (e) {
      console.error('Error al descargar fragmento', e);
      setAviso('No se pudo descargar el fragmento: ' + ((e && e.message) || e));
      try { els.forEach(v => { try { document.body.removeChild(v); } catch (_) {} }); } catch (_) {}
      try { if (canvas && canvas.parentNode) document.body.removeChild(canvas); } catch (_) {}
    } finally {
      setDescargandoMontaje(false);
      setProgresoDescarga(0);
    }
    return true;
  };

  const insertarTransicion = (modelo, dur, soloHuecos, cerrar = true) => {
    const nombres = { crossfade: 'Crossfade', negro: 'Fundido a negro', flash: 'Flash blanco', 'slide-left': 'Deslizar izquierda', 'slide-right': 'Deslizar derecha', 'zoom-in': 'Zoom entrada', wipe: 'Barrido' };
    const nueva = (id) => ({ id: id ?? Date.now(), tipo: 'transicion', modelo, videoUrl: null, imagenUrl: null, concepto: modelo === 'negro' ? nombres[modelo] : `${nombres[modelo] || modelo} ${dur}s`, duracion: dur });
    if (!soloHuecos) {
      const sel = filaSelMontaje;
      const ix = (filasMontaje || []).findIndex(f => f && f.id === sel);
      if (sel == null || ix < 0) { setAviso('Selecciona una línea para añadir la transición'); return; }
      if (filasMontaje[ix].tipo !== 'transicion' && ix >= filasMontaje.length - 1) { setAviso('La transición necesita una fila debajo de la seleccionada'); return; }
      let nuevoId = null;
      if (filasMontaje[ix].tipo === 'transicion') nuevoId = filasMontaje[ix].id;
      else if (filasMontaje[ix + 1] && filasMontaje[ix + 1].tipo === 'transicion') nuevoId = filasMontaje[ix + 1].id;
      else nuevoId = Date.now();
      setFilasMontaje(prev => {
        const copy = [...prev];
        const j = copy.findIndex(f => f && f.id === sel);
        if (j < 0) return prev;
        if (copy[j].tipo === 'transicion') { copy[j] = nueva(copy[j].id); return copy; }
        if (j >= copy.length - 1) return prev;
        if (copy[j + 1] && copy[j + 1].tipo === 'transicion') copy[j + 1] = nueva(copy[j + 1].id);
        else copy.splice(j + 1, 0, nueva(nuevoId));
        return copy;
      });
      setLineasSelMontaje(prev => ({ ...prev, [nuevoId]: true }));
      if (cerrar) setShowTransiciones(false);
      return;
    }
    const nuevosIds = [];
    const base = [...filasMontaje];
    if (base.length < 2) { if (cerrar) setShowTransiciones(false); return; }
    const esMedia = (x) => x && x.tipo !== 'transicion';
    const resultado = [];
    for (let i = 0; i < base.length; i++) {
      resultado.push(base[i]);
      if (i < base.length - 1 && esMedia(base[i]) && esMedia(base[i + 1])) {
        const nid = Date.now() + i + Math.floor(Math.random() * 10000);
        nuevosIds.push(nid);
        resultado.push(nueva(nid));
      }
    }
    if (nuevosIds.length === 0) { if (cerrar) setShowTransiciones(false); return; }
    setFilasMontaje(resultado);
    setLineasSelMontaje(prev => { const o = { ...prev }; nuevosIds.forEach(id => { o[id] = true; }); return o; });
    if (cerrar) setShowTransiciones(false);
  };

  useEffect(() => {
    cargarVideosBD().then(v => {
      const vivos = (v || []).filter(x => !x || typeof x.videoUrl !== 'string' || !x.videoUrl.startsWith('blob:') || x.videoUrl.startsWith(window.location.origin));
      if (vivos.length > 0) setVideosBD(vivos);
      bdCargadoRef.current = true;
    }).catch(() => { try { bdCargadoRef.current = true; } catch (_) {} });
    setVideosBD(prev => (prev || []).filter(x => !x || typeof x.videoUrl !== 'string' || !x.videoUrl.startsWith('blob:') || x.videoUrl.startsWith(window.location.origin)));
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => guardarVideosBD(videosBD), 1500);
    return () => clearTimeout(timer);
  }, [videosBD]);

  useEffect(() => {
    if (bdCargadoRef.current && videosBD.length === 0) {
      setFilasMontaje([]);
      setCortes([]);
      setDuracionCortes({});
      setNombreCortes({}); setAccionCortes({});
      setFiltroAccionCortes('');
      setLineasSelMontaje({});
      setPreviewMontaje(null);
    }
  }, [videosBD.length]);

  // A partir del registro de acciones de un partido (app futbol) genera la
  // misma estructura que el "Exportar base datos" de futbol: filas de cortes y
  // los mapas de cortes (inicio -> duracion / nombre / accion). Asi una copia
  // de partido (datos J*.json) tambien se puede cargar aqui. Los inicios son
  // minutos de PARTIDO; el desfase de sincronizacion se aplica al importar.
  const filasDesdeActionLog = (actionLog) => {
    const log = Array.isArray(actionLog) ? actionLog : (actionLog && typeof actionLog === 'object' ? Object.values(actionLog) : []);
    const excluidas = ['1ª PARTE', '2ª PARTE', 'FIN', 'FIN 1ª PARTE', 'FIN 2ª PARTE', 'ON PROPIO', 'OFF PROPIO', 'ON RIVAL', 'OFF RIVAL'];
    const accionesConTiempo = log.filter(e => e && e.time && e.type === 'accion' && !excluidas.includes(e.name));
    const filas = [];
    accionesConTiempo.forEach((e, i) => {
      const parts = String(e.time).split(':').map(Number);
      const secs = (parts[0] || 0) * 60 + (parts[1] || 0);
      const videoSecs = Math.max(0, secs);
      const duracion = 10;
      const accionIdx = log.findIndex(a => a === e);
      const fins = [];
      for (let fi = accionIdx - 1; fi >= 0; fi--) {
        const prev = log[fi];
        if (!prev) break;
        if (prev.type === 'finalizacion') { if (prev.name) fins.push(prev.name); continue; }
        if (prev.type === 'accion') break;
      }
      fins.reverse();
      filas.push({ id: Date.now() + i, concepto: fins.length ? fins.join(' - ') : e.name, accion: e.name, finalizacion: fins.join(' - '), finalizaciones: fins, inicio: videoSecs, fin: videoSecs + duracion, duracion, numCorte: 0, videoUrl: null });
    });
    const ordenadas = filas.sort((a, b) => a.inicio - b.inicio).map((f, i) => ({ ...f, numCorte: i + 1 }));
    const cortes = [];
    const duracionCortes = {};
    const nombreCortes = {};
    const accionCortes = {};
    const iniciosUsados = new Set();
    ordenadas.forEach(f => {
      let ini = Math.round(Number(f.inicio) * 1000) / 1000;
      while (iniciosUsados.has(ini)) ini = Math.round((ini + 0.04) * 1000) / 1000;
      iniciosUsados.add(ini);
      cortes.push(ini);
      duracionCortes[String(ini)] = f.duracion;
      nombreCortes[String(ini)] = f.concepto;
      accionCortes[String(ini)] = f.accion;
    });
    return { cortes: { cortes, duracionCortes, nombreCortes, accionCortes, cortesEditados: {} }, filas: ordenadas };
  };

  const importarMontaje = (file) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        let data = JSON.parse(reader.result);
        // Exports v3: los base64 repetidos se guardan una sola vez en __datos
        // y en el resto del archivo hay tokens. Se reconstruyen antes de
        // seguir con la importación normal.
        if (data && Array.isArray(data.__datos)) {
          const tabla = data.__datos;
          const reToken = new RegExp(TOKEN_DEDUP + '(\\d+)__', 'g');
          const expandir = (v) => {
            if (typeof v === 'string') return v.replace(reToken, (m, i) => tabla[Number(i)] || m);
            if (Array.isArray(v)) return v.map(expandir);
            if (v && typeof v === 'object') { for (const k of Object.keys(v)) v[k] = expandir(v[k]); return v; }
            return v;
          };
          data = expandir(data);
          delete data.__datos;
        }
        // Los exports antiguos repiten el mismo base64 en varias listas. Se
        // internan para que el estado no mantenga decenas de copias del mismo
        // dato (era lo que agotaba la memoria al volver a exportar).
        const vistosDatos = new Map();
        const internar = (v) => {
          if (typeof v === 'string') {
            if (v.length > 100 && v.startsWith('data:')) {
              if (!vistosDatos.has(v)) vistosDatos.set(v, v);
              return vistosDatos.get(v);
            }
            return v;
          }
          if (Array.isArray(v)) return v.map(internar);
          if (v && typeof v === 'object') { for (const k of Object.keys(v)) v[k] = internar(v[k]); return v; }
          return v;
        };
        internar(data);
        // Un archivo guardado con el botón «Guardar» de la hoja Cortes es un
        // export de cortes (app='tratamiento-dibujos-cortes'): no trae 'filas',
        // así que el import de montaje lo rechazaría. Se lee aquí como cortes
        // y se deja constancia en la tabla de la hoja Base de datos.
        const esExportCortes = data && (data.app === 'tratamiento-dibujos-cortes' || (Array.isArray(data.cortes) && !Array.isArray(data.filas)));
        if (esExportCortes) {
          await aplicarArchivoCortes(data, file);
          return;
        }
        // Notas de voz (export "base datos" de futbol): se guardan antes de
        // transformar el formato, porque la rama "copia de partido" reemplaza data.
        const audiosBD = data && data.payload && data.payload.audios && typeof data.payload.audios === 'object'
          ? Object.entries(data.payload.audios).map(([id, a], ix) => ({
              id,
              numero: a && a.numero != null ? a.numero : ix + 1,
              minuto: (a && a.minuto) || '',
              texto: (a && (a.texto || a.nota)) || '',
              dataUrl: (a && (a.dataUrl || a.audio)) || null,
              audio: (a && (a.audio || a.dataUrl)) || null,
              tipo: (a && a.tipo) || 'audio/mpeg',
              fecha: (a && a.fecha) || null,
              nombre: (a && a.nombre) || null
            }))
          : null;
        const notasImp = Array.isArray(data && data.notasVoz)
          ? data.notasVoz
          : (Array.isArray(data && data.notas)
            ? data.notas
            : (Array.isArray(data && data.voiceNotes)
              ? data.voiceNotes
              : (audiosBD || [])));
        setNotasVoz(notasImp);
        // Una copia de partido de la app futbol (app='futboltotal-copia-partido')
        // no trae la lista 'filas'. Se derivan los cortes de su registro de
        // acciones (payload.actionLog / actionLog) para poder cargarla aqui.
        if (data && !Array.isArray(data.filas)) {
          const origen = (data.payload && typeof data.payload === 'object') ? data.payload : data;
          const alRaw = origen && origen.actionLog;
          const actionLog = Array.isArray(alRaw) ? alRaw : (alRaw && typeof alRaw === 'object' ? Object.values(alRaw) : null);
          if (Array.isArray(actionLog) && actionLog.length) {
            const m2 = actionLog.find(x => x && x.name === '2ª PARTE' && x.time);
            const seg2 = m2 ? (() => { const p = String(m2.time).split(':').map(Number); return (p[0] || 0) * 60 + (p[1] || 0); })() : null;
            data = { app: 'tratamiento-dibujos', version: 5, guardado: new Date().toISOString(), videoTimeOffset: origen.videoTimeOffset, videoTimeOffset2: origen.videoTimeOffset2, segundaParteDesde: seg2, ...filasDesdeActionLog(actionLog) };
          }
        }
        // El archivo guarda los inicios como minutos de PARTIDO. Si trae el
        // desfase de sincronizacion (inicio 1ª / 2ª parte), aqui se pasa todo a
        // minutos de VIDEO sumando el offset de su parte, para que los cortes
        // caigan en el punto correcto de la grabacion.
        const aOff = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) ? null : Math.floor(Number(v));
        const off1 = aOff(data && data.videoTimeOffset);
        const off2 = aOff(data && data.videoTimeOffset2);
        const seg2 = (data && Number.isFinite(Number(data.segundaParteDesde))) ? Number(data.segundaParteDesde) : null;
        const tieneOffsets = off1 != null || off2 != null;
        // Un export de montaje/cortes guarda los tiempos en minutos de VIDEO y
        // solo trae los offsets para poder mostrar el minuto de PARTIDO: hay que
        // NO volver a convertirlos (si no, se desfasarian dos veces).
        const cortesEnVideo = !!(data && data.cortesEnVideo === true);
        const hayOff = tieneOffsets && !cortesEnVideo;
        // Offsets del archivo importado (partido -> vídeo). Se guardan para poder
        // situar, p. ej., el minuto de las notas de voz en el reproductor.
        setOffsetCortes(tieneOffsets ? { off1, off2, seg2 } : { off1: null, off2: null, seg2: null });
        const f1 = off1 != null ? off1 : (off2 != null ? off2 : 0);
        const f2 = off2 != null ? off2 : f1;
        const aplicar = (t) => {
          const n = Number(t);
          if (!Number.isFinite(n)) return t;
          if (!hayOff) return n;
          const off = (seg2 != null && n >= seg2) ? f2 : f1;
          return Math.round((n + off) * 1000) / 1000;
        };
        const remapaClaves = (obj) => {
          const o = {};
          if (obj && typeof obj === 'object') for (const k of Object.keys(obj)) o[String(aplicar(k))] = obj[k];
          return o;
        };
        const filas = Array.isArray(data) ? data : data.filas;
        if (!Array.isArray(filas)) { window.alert('El archivo no tiene cortes que se puedan cargar (no es un export de cortes/montaje ni una copia de partido).'); return; }
        // Notas de voz dentro de las filas: el export de la hoja «videos» de
        // futbol guarda cada nota como una fila con audioUrl y su minuto en
        // inicio. Se leen ANTES de convertir inicio a segundos de vídeo, para
        // que el minuto de la nota siga siendo el de PARTIDO.
        if (!notasImp.length) {
          // El minuto de la nota se guarda en tiempo de PARTIDO (seekMinutoNota
          // le suma el offset). Si las filas ya vienen en segundos de vídeo
          // (cortesEnVideo), se les resta el offset de su parte.
          const minutoDeFila = (t) => {
            const n = Number(t);
            if (!Number.isFinite(n)) return '';
            if (!tieneOffsets) return formatoTiempo(n);
            const off = cortesEnVideo ? ((seg2 != null && n >= seg2 + f2) ? f2 : f1) : 0;
            return formatoTiempo(Math.max(0, n - off));
          };
          const derivadas = filas
            .filter(f => f && typeof f.audioUrl === 'string' && f.audioUrl.startsWith('data:audio'))
            .map((f, i) => {
              const inicio = f.inicio != null ? minutoDeFila(f.inicio) : '';
              return {
                numero: i + 1,
                minuto: inicio,
                inicio,
                fin: f.fin != null ? minutoDeFila(f.fin) : '',
                texto: (f.concepto && f.concepto !== 'NOTA VOZ' ? f.concepto : '') || '',
                dataUrl: f.audioUrl,
                audio: f.audioUrl,
                tipo: f.audioUrl.slice(5, f.audioUrl.indexOf(';')) || 'audio/mpeg',
                nombre: null,
                fecha: null
              };
            });
          if (derivadas.length) setNotasVoz(derivadas);
        }
        if (hayOff) filas.forEach(f => { if (f) { if (f.inicio != null) f.inicio = aplicar(f.inicio); if (f.fin != null) f.fin = aplicar(f.fin); } });
        const ids = new Set();
        const filasUnicas = filas.filter(f => {
          if (!f || ids.has(f.id)) return false;
          ids.add(f.id);
          return true;
        });
        const nFilas = filasUnicas.length;
        setArchivosBD(prev => {
          const reg = { id: Date.now(), nombre: file.name, nFilas };
          const ix = prev.findIndex(x => x.nombre === file.name);
          if (ix >= 0) { const copy = [...prev]; copy[ix] = reg; return copy; }
          return [...prev, reg];
        });
        const capturasImportadas = [];
        if (Array.isArray(data.animaciones)) {
          for (const a of data.animaciones) {
            if (!a || a.id == null || !a.videoDataUrl) continue;
            const url = await dataUrlAVideoBlobUrl(a.videoDataUrl);
            if (!url) continue;
            videoDataUrlCacheRef.current.set(url, a.videoDataUrl);
            capturasImportadas.push({ id: a.id, dataUrl: null, baseDataUrl: a.baseDataUrl || null, videoUrl: url, duracion: 4, duracionAnim: a.duracionAnim || 4, figuras: normalizarFiguras(a.figuras), tiempo: a.tiempo ?? 0, insertarEn: null });
          }
        }
        if (Array.isArray(data.fotos)) {
          for (const f of data.fotos) {
            if (!f || f.id == null || !f.dataUrl) continue;
            const ix = capturasImportadas.findIndex(c => c && c.id === f.id);
            if (ix >= 0) {
              const ex = capturasImportadas[ix];
              capturasImportadas[ix] = { ...ex, dataUrl: f.dataUrl, tiempo: f.tiempo ?? ex.tiempo, figuras: (ex.figuras && ex.figuras.length > 0) ? ex.figuras : normalizarFiguras(f.figuras), baseDataUrl: ex.baseDataUrl || f.baseDataUrl || null };
            } else {
              capturasImportadas.push({ id: f.id, dataUrl: f.dataUrl, baseDataUrl: f.baseDataUrl || null, videoUrl: null, duracion: 4, duracionAnim: f.duracionAnim || 4, figuras: normalizarFiguras(f.figuras), tiempo: f.tiempo ?? 0, insertarEn: null });
            }
          }
        }
        if (capturasImportadas.length) {
          setCapturas(prev => {
            const map = new Map(prev.map(c => [c.id, c]));
            for (const c of capturasImportadas) {
              if (map.has(c.id)) {
                const existing = map.get(c.id);
                map.set(c.id, { ...existing, ...c, videoUrl: c.videoUrl || existing.videoUrl, dataUrl: c.dataUrl || existing.dataUrl, figuras: (c.figuras && c.figuras.length > 0) ? c.figuras : (existing.figuras || []), baseDataUrl: c.baseDataUrl || existing.baseDataUrl || null });
              } else {
                map.set(c.id, c);
              }
            }
            return [...map.values()];
          });
        }
        const esExportDeCortes = filas.some(f => f && Object.prototype.hasOwnProperty.call(f, 'accion'));
        // Los cortes viajan tanto en un export de cortes como en el de montaje
        // (exportarMontaje incrusta datosCortes()), asi que se restauran en
        // ambos casos. Solo las filas se tratan segun el tipo de archivo.
        const dc = Array.isArray(data.cortes) ? { cortes: data.cortes } : (data.cortes || {});
        if (Array.isArray(dc.cortes) && dc.cortes.length) {
          const lista = dc.cortes.filter(c => Number.isFinite(Number(c))).map(c => Number(aplicar(c))).sort((a, b) => a - b);
          if (lista.length) {
            setCortes(lista);
            setFiltroAccionCortes('');
            if (dc.duracionCortes && typeof dc.duracionCortes === 'object') setDuracionCortes(hayOff ? remapaClaves(dc.duracionCortes) : { ...dc.duracionCortes });
            if (dc.nombreCortes && typeof dc.nombreCortes === 'object') setNombreCortes(hayOff ? remapaClaves(dc.nombreCortes) : { ...dc.nombreCortes });
            if (dc.accionCortes && typeof dc.accionCortes === 'object') setAccionCortes(hayOff ? remapaClaves(dc.accionCortes) : { ...dc.accionCortes });
            else setAccionCortes({});
            if (dc.cortesEditados && typeof dc.cortesEditados === 'object') setCortesEditados(hayOff ? remapaClaves(dc.cortesEditados) : { ...dc.cortesEditados });
            if (dc.fotoPorCorte && typeof dc.fotoPorCorte === 'object') setFotoPorCorte(hayOff ? remapaClaves(dc.fotoPorCorte) : { ...dc.fotoPorCorte });
          }
        }
        // Un export de cortes (por ejemplo *_para_tratamiento_bd.json, generado
        // desde la app analisis) trae las filas con 'accion': son la lista de
        // cortes, no lineas de Montaje. Solo un export de montaje las restaura.
        const esExportDeMontaje = data.app === 'tratamiento-dibujos-montaje' || (!data.app && !esExportDeCortes);
        if (esExportDeMontaje) {
          // El export guarda los medios como data URL (videoDataUrl /
          // imagenDataUrl) y anula videoUrl / imagenUrl, asi que hay que
          // volver a convertirlos a URL utilizables.
          const filasRestauradas = [];
          let faltanVideos = false;
          for (const f of filasUnicas) {
            const copia = { ...f };
            if (!copia.videoUrl && copia.videoDataUrl) {
              const url = await dataUrlAVideoBlobUrl(copia.videoDataUrl);
              if (url) { videoDataUrlCacheRef.current.set(url, copia.videoDataUrl); copia.videoUrl = url; }
              delete copia.videoDataUrl;
            }
            // Vídeos grandes del export: no viajan en el JSON, se recuperan
            // del IndexedDB de este navegador mediante la clave guardada.
            if (!copia.videoUrl && copia.videoBlobKey) {
              const blob = await leerBlobVideoExport(copia.videoBlobKey);
              if (blob) copia.videoUrl = URL.createObjectURL(blob);
              else faltanVideos = true;
              delete copia.videoBlobKey;
            }
            if (!copia.imagenUrl && copia.imagenDataUrl) { copia.imagenUrl = copia.imagenDataUrl; delete copia.imagenDataUrl; }
            filasRestauradas.push(copia);
          }
          if (faltanVideos) setAviso('Hay vídeos que no se incrustan en el JSON y no están en este navegador. Vuelve a cargarlos en Montaje.');
          setFilasMontaje(filasRestauradas.map((f, idx) => f.numCorte != null ? f : { ...f, numCorte: (f.tipo === 'transicion' || f.tipo === 'imagen') ? null : filasRestauradas.slice(0, idx + 1).filter(x => x.tipo !== 'transicion' && x.tipo !== 'imagen').length }));
          setLineasSelMontaje({});
          setPreviewMontaje(null);
        }
      } catch (e) {
        console.error('Error al importar montaje', e);
      }
    };
    reader.readAsText(file);
  };

  const descargarJson = async (blob, nombre) => {
    // En Chromium se escribe directamente en el archivo elegido: evita depender
    // de un blob: gigante y de que el navegador decida navegar a él en vez de
    // descargarlo (página en blanco y ningún archivo guardado).
    if (typeof window.showSaveFilePicker === 'function') {
      try {
        const handle = await window.showSaveFilePicker({
          suggestedName: nombre,
          types: [{ description: 'JSON', accept: { 'application/json': ['.json'] } }]
        });
        const writable = await handle.createWritable();
        await writable.write(blob);
        await writable.close();
        return;
      } catch (e) {
        if (e && e.name === 'AbortError') return;
        console.error('Error guardando con showSaveFilePicker, se usa descarga clásica', e);
      }
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = nombre;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    // Un JSON grande puede tardar más de 10 s en copiarse al archivo; si se
    // revoca antes, la descarga falla y no se guarda nada.
    setTimeout(() => { try { a.remove(); } catch (_) {} try { URL.revokeObjectURL(url); } catch (_) {} }, 300000);
  };

  const exportarMontaje = async () => {
    try {
      const videoNameBD = (videosBD.length > 0 && videosBD[0].nombre ? videosBD[0].nombre.replace(/\.[^.]+$/, '') : 'montaje');
      const nombreDefecto = `resumen_${videoNameBD}.json`;
      const entrada = window.prompt('Nombre del archivo a descargar (se añade .json):', nombreDefecto);
      if (entrada === null) return;
      const nombreLimpio = (entrada.trim().replace(/[\\/:*?"<>|]+/g, '_').replace(/\.json$/i, '') || nombreDefecto);
      const incrustar = async (url) => {
        if (!url || typeof url !== 'string') return null;
        if (url.startsWith('data:')) return url;
        if (videoDataUrlCacheRef.current.has(url)) return videoDataUrlCacheRef.current.get(url);
        if (url.startsWith('blob:')) {
          const r = await videoBlobADataUrl(url);
          if (r) videoDataUrlCacheRef.current.set(url, r);
          return r;
        }
        return null;
      };
      const filas = [];
      const cacheVideos = new Map();
      for (const f of (filasMontaje || [])) {
        const copia = { ...f };
        if (f && f.videoUrl && f.videoUrl.startsWith('blob:')) {
          copia.videoUrl = null;
          Object.assign(copia, await videoParaExport(f.videoUrl, cacheVideos, f.concepto));
        }
        if (f && f.imagenUrl && f.imagenUrl.startsWith('blob:')) {
          copia.imagenDataUrl = await videoBlobADataUrl(f.imagenUrl);
          copia.imagenUrl = null;
        }
        filas.push(copia);
      }
      const animaciones = [];
      for (const c of (capturas || [])) {
        if (!c || !c.videoUrl) continue;
        animaciones.push({ id: c.id, tiempo: c.tiempo ?? null, duracionAnim: c.duracionAnim || 4, videoDataUrl: await incrustar(c.videoUrl), figuras: c.figuras || [], baseDataUrl: c.baseDataUrl || null });
      }
      const fotos = (capturas || [])
        .filter(c => c && c.dataUrl)
        .map(c => ({ id: c.id, tiempo: c.tiempo ?? null, dataUrl: c.dataUrl, duracionAnim: c.duracionAnim || 4, figuras: c.figuras || [], baseDataUrl: c.baseDataUrl || null }));
      const { esqueleto, datos } = dedupParaExport({ app: 'tratamiento-dibujos-montaje', version: 3, guardado: new Date().toISOString(), cortes: datosCortes(), ...syncCortes(), filas, animaciones, fotos });
      // Cada base64 se guarda una sola vez en __datos y en su lugar queda un
      // token corto. Al importar se reconstruye; los exports antiguos (sin
      // __datos) siguen cargando igual. Así el JSON pasa de ~135 MB a ~54 MB
      // y el navegador no se queda sin memoria al descargarlo.
      esqueleto.__datos = datos;
      const contenido = JSON.stringify(esqueleto);
      const blob = new Blob([contenido], { type: 'application/json' });
      await descargarJson(blob, `${nombreLimpio}.json`);
    } catch (e) {
      console.error('Error al exportar el montaje', e);
      window.alert('No se pudo exportar el montaje: ' + (e?.message || e));
    }
  };

  const regenerarVideosAnim = async () => {
    // Regenera TODAS: las hechas antes van a 30 fps y dan tirones al
    // descargarse (la descarga muestrea a 25); las nuevas van a 25 fps.
    const lista = (capturas || []).filter(c => c && Array.isArray(c.figuras) && c.figuras.length > 0 && (c.baseDataUrl || c.dataUrl));
    if (!lista.length) { setAviso('No hay animaciones que regenerar'); return; }
    if (exportando) { setAviso('Ocupado, espera a que termine'); return; }
    animsRegenRef.current.clear();
    setExportando(true);
    setProgresoRegen(0);
    let ok = 0;
    const fallos = [];
    try {
      for (let i = 0; i < lista.length; i++) {
        const c = lista[i];
        const v = Math.round((i / lista.length) * 100);
        setProgresoVideo(v);
        setProgresoRegen(v);
        try {
          const fondo = c.baseDataUrl || c.dataUrl;
          const im = await new Promise((res, rej) => { const x = new Image(); x.onload = () => res(x); x.onerror = rej; x.src = fondo; });
          const w = im.naturalWidth || 1280;
          const h = im.naturalHeight || 720;
          const figs = normalizarFiguras(c.figuras || []);
          const figurasFn = (t) => {
            const p = Math.min(1, Math.max(0, (t - 200) / 3600));
            const e = 1 - Math.pow(1 - p, 3);
            return figs.map(f => ({ ...f, crecimiento: e })).map(f => svgFigura(f, { w, h })).join('');
          };
          const gv = await generarVideo(figurasFn, fondo, w, h, (p) => { const vv = Math.round(((i + p / 100) / lista.length) * 100); setProgresoVideo(vv); setProgresoRegen(vv); });
          if (gv && gv.url) {
            try { videoDataUrlCacheRef.current.set(gv.url, await videoBlobADataUrl(gv.url)); } catch (_) {}
            const dur = gv.duracion || 4;
            setCapturas(prev => prev.map(x => (x && x.id === c.id) ? { ...x, videoUrl: gv.url, duracionAnim: dur } : x));
            ok++;
          } else { fallos.push(String(c.id)); }
        } catch (_) { fallos.push(String(c.id)); }
      }
    } finally {
      setExportando(false);
      setProgresoVideo(0);
      setProgresoRegen(null);
    }
    setAviso(`Vídeos regenerados: ${ok}/${lista.length}` + (fallos.length ? '. Fallos: ' + fallos.join(', ') : ''));
  };

  const descargarMontaje = async () => {
    const items = filasMontaje;
    const mediaItems = items.filter(f => f.tipo !== 'transicion');
    if (mediaItems.length === 0) return;
    setDescargandoMontaje(true);
    setProgresoDescarga(0);
    let canvas = null;
    let ctx = null;
    let rec = null;
    const mediaEls = [];
    try {
      const w = 1280;
      const h = 720;
      canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      canvas.style.cssText = 'position:fixed;bottom:0;right:0;width:1px;height:1px;opacity:0.01;z-index:99999;';
      document.body.appendChild(canvas);
      ctx = canvas.getContext('2d');
      const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9') ? 'video/webm;codecs=vp9' : 'video/webm';
      const stream = canvas.captureStream(0);
      const videoTrack = stream.getVideoTracks()[0];
      const requestFrame = () => { try { videoTrack.requestFrame(); } catch (_) {} };
      rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 3500000 });
      const chunks = [];
      rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };

      for (const item of mediaItems) {
        if (item.tipo === 'imagen' && item.imagenUrl) {
          const img = document.createElement('img');
          img.crossOrigin = 'anonymous';
          img.style.cssText = 'position:fixed;opacity:0.01;pointerEvents:none;width:1px;height:1px;left:0;top:0;';
          document.body.appendChild(img);
          await new Promise((res) => { img.onload = res; img.onerror = res; img.src = item.imagenUrl; });
          try { if (img.decode) await img.decode(); } catch (_) {}
          mediaEls.push({ el: img, tipo: 'imagen', duracion: item.duracion || 4, inicio: 0, fin: null });
        } else if (item.videoUrl) {
          const vid = document.createElement('video');
          vid.muted = true; vid.playsInline = true; vid.preload = 'auto'; vid.src = item.videoUrl;
          vid.style.cssText = 'position:fixed;opacity:0.01;pointerEvents:none;width:1px;height:1px;left:0;top:0;';
          document.body.appendChild(vid);
          await new Promise((res) => {
            let done = false;
            const finish = () => { if (done) return; done = true; res(); };
            vid.onloadeddata = finish;
            vid.oncanplay = finish;
            vid.onerror = finish;
            setTimeout(finish, 1500);
          });
          const fullDur = (isFinite(vid.duration) && vid.duration > 0) ? vid.duration : 5;
          const inicio = item.inicio != null && isFinite(Number(item.inicio)) ? Number(item.inicio) : 0;
          const fin = item.fin != null && isFinite(Number(item.fin)) ? Number(item.fin) : fullDur;
          const segDur = item.duracion != null && isFinite(Number(item.duracion)) ? Number(item.duracion) : (fin > inicio ? fin - inicio : fullDur);
          mediaEls.push({ el: vid, tipo: 'video', duracion: segDur, inicio, fin });
        }
      }

      const segs = [];
      let mediaIdx = 0;
      for (let i = 0; i < items.length; i++) {
        if (items[i].tipo === 'transicion') {
          segs.push({ tipo: 'transicion', modelo: items[i].modelo || 'crossfade', duracion: items[i].duracion || 2 });
        } else {
          if (mediaIdx < mediaEls.length) {
            const me = mediaEls[mediaIdx];
            segs.push({ tipo: me.tipo, el: me.el, duracion: me.duracion, inicio: me.inicio, fin: me.fin });
            mediaIdx++;
          }
        }
      }
      // Pre-dibujar primer frame antes de iniciar grabación para evitar fotograma negro inicial (respeta inicio/fin del corte)
      if (segs.length > 0) {
        const first = segs[0];
        if (first.tipo !== 'transicion' && first.el) {
          if (first.tipo === 'imagen') {
            try { ctx.drawImage(first.el, 0, 0, w, h); } catch (_) {}
          } else {
            const v = first.el;
            const ini = first.inicio != null ? Number(first.inicio) : 0;
            try {
              if (Math.abs(v.currentTime - ini) > 0.05) {
                await new Promise(res => {
                  let done = false;
                  const fin = () => { if (done) return; done = true; v.removeEventListener('seeked', fin); res(); };
                  v.addEventListener('seeked', fin, { once: true });
                  try { v.currentTime = ini; } catch (_) { fin(); }
                  setTimeout(fin, 600);
                });
              }
              await playConTope(v, 8000);
            } catch (_) {}
            if (v.readyState < 2) {
              await new Promise(res => {
                let done = false;
                const fin = () => { if (done) return; done = true; res(); };
                v.onloadeddata = fin; v.oncanplay = fin; v.onerror = fin;
                setTimeout(fin, 600);
              });
            }
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
            try { ctx.drawImage(v, 0, 0, w, h); } catch (_) {}
            await new Promise(r => setTimeout(r, 80));
          }
        } else if (first.tipo === 'transicion') {
          // dibujar el siguiente segmento no-transición como primer frame
          const nextSeg = segs.find((s, i) => i > 0 && s.tipo !== 'transicion');
          if (nextSeg && nextSeg.el) {
            const el = nextSeg.el;
            const ok = el.tagName === 'IMG' ? el.complete : el.readyState >= 2;
            if (ok) {
              try { ctx.drawImage(el, 0, 0, w, h); } catch (_) {}
            } else {
              ctx.fillStyle = '#111'; ctx.fillRect(0, 0, w, h);
            }
          } else {
            ctx.fillStyle = '#111'; ctx.fillRect(0, 0, w, h);
          }
        }
      }
      rec.start(250);
      requestFrame();

      const resultado = await new Promise((resolve) => {
        let terminado = false;
        let currentSeg = 0;
        let segElapsed = 0;
        let prevEl = null;
        let nextEl = null;
        let crossfadeElapsed = 0;
        const totalSegs = segs.length;
        const totalDur = segs.reduce((s, seg) => s + seg.duracion, 0);

        const terminar = (error) => {
          if (terminado) return;
          terminado = true;
          try { rec.stop(); } catch (_) {}
          mediaEls.forEach(m => { try { document.body.removeChild(m.el); } catch (_) {} });
          try { document.body.removeChild(canvas); } catch (_) {}
          setDescargandoMontaje(false);
          setProgresoDescarga(0);
          if (error) { resolve(null); return; }
          rec.onstop = async () => {
            const blob = new Blob(chunks, { type: mime });
            let finalBlob = blob;
            let trimmed = false;
            try {
              setProgresoDescarga(100);
              const fd = new FormData();
              fd.append('video', blob, 'montaje.webm');
              fd.append('trimStart', '0.2');
              const resp = await fetchConTimeout('http://localhost:3001/api/trim-webm', { method: 'POST', body: fd }, 10000);
              if (resp && resp.ok) {
                finalBlob = await resp.blob();
                trimmed = true;
              }
            } catch (_) {}
            const url = URL.createObjectURL(finalBlob);
            const a = document.createElement('a');
            a.href = url; a.download = 'montaje.webm'; a.click();
            setAviso(trimmed ? 'Montaje descargado (negro inicial recortado)' : 'Montaje descargado SIN recorte: enciende server.js (puerto 3001)');
            setTimeout(() => URL.revokeObjectURL(url), 5000);
            resolve(url);
          };
        };

        let nextReady = false;
        let waitingNextEl = null;
        let lastFrameTime = performance.now();

        const loop = () => {
          if (terminado) return;
          if (currentSeg >= segs.length) { terminar(false); return; }
          const now = performance.now();
          const dt = (now - lastFrameTime) / 1000;
          lastFrameTime = now;
          const seg = segs[currentSeg];
          segElapsed += dt;

          if (seg.tipo === 'transicion') {
            crossfadeElapsed += dt;
            const t = Math.min(crossfadeElapsed / seg.duracion, 1);
            const modelo = seg.modelo || 'crossfade';
            const dibujar = (el, alpha) => {
              if (!el) return;
              const ok = el.tagName === 'IMG' ? el.complete : el.readyState >= 2;
              if (!ok) return;
              ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
              try { ctx.drawImage(el, 0, 0, w, h); } catch (_) {}
            };
            if (modelo === 'negro') {
              ctx.globalAlpha = 1;
              ctx.fillStyle = '#000000';
              ctx.fillRect(0, 0, w, h);
              if (t < 0.5) dibujar(prevEl, 1 - t * 2);
              else dibujar(nextEl, (t - 0.5) * 2);
            } else if (modelo === 'flash') {
              dibujar(t < 0.5 ? prevEl : nextEl, 1);
              ctx.globalAlpha = Math.max(0, Math.min(1, 1 - Math.abs(2 * t - 1)));
              ctx.fillStyle = '#ffffff';
              ctx.fillRect(0, 0, w, h);
            } else if (modelo === 'slide-left') {
              ctx.globalAlpha = 1;
              try { ctx.drawImage(nextEl, w * t, 0, w, h); } catch (_) {}
              try { ctx.drawImage(prevEl, -w * (1 - t), 0, w, h); } catch (_) {}
            } else if (modelo === 'slide-right') {
              ctx.globalAlpha = 1;
              try { ctx.drawImage(nextEl, -w * t, 0, w, h); } catch (_) {}
              try { ctx.drawImage(prevEl, w * (1 - t), 0, w, h); } catch (_) {}
            } else if (modelo === 'zoom-in') {
              ctx.globalAlpha = 1;
              dibujar(prevEl, 1 - t);
              const s = 0.5 + t * 0.5;
              const ox = w * (1 - s) / 2;
              const oy = h * (1 - s) / 2;
              try { ctx.drawImage(nextEl, ox, oy, w * s, h * s); } catch (_) {}
            } else if (modelo === 'wipe') {
              ctx.globalAlpha = 1;
              try { ctx.drawImage(prevEl, 0, 0, w, h); } catch (_) {}
              ctx.save();
              ctx.beginPath();
              ctx.rect(0, 0, w * t, h);
              ctx.clip();
              try { ctx.drawImage(nextEl, 0, 0, w, h); } catch (_) {}
              ctx.restore();
            } else {
              ctx.globalAlpha = 1;
              const prevOk = prevEl ? (prevEl.tagName === 'IMG' ? prevEl.complete : prevEl.readyState >= 2) : false;
              const nextOk = nextEl ? (nextEl.tagName === 'IMG' ? nextEl.complete : nextEl.readyState >= 2) : false;
              if (prevOk && nextOk) {
                dibujar(prevEl, 1 - t);
                dibujar(nextEl, t);
              } else if (prevOk) {
                dibujar(prevEl, 1);
              } else if (nextOk) {
                dibujar(nextEl, 1);
              }
            }
            ctx.globalAlpha = 1;
            requestFrame();
            if (crossfadeElapsed >= seg.duracion) {
              if (prevEl) { try { prevEl.pause && prevEl.pause(); } catch (_) {} }
              prevEl = nextEl;
              if (prevEl) {
                if (prevEl.tagName === 'IMG') { /* images don't need play */ }
                else {
                  const ini = segs[currentSeg + 1] && segs[currentSeg + 1].inicio != null ? Number(segs[currentSeg + 1].inicio) : 0;
                  try { if (Math.abs(prevEl.currentTime - ini) > 0.05) prevEl.currentTime = ini; } catch (_) {}
                  prevEl.play().catch(() => {});
                }
              }
              nextEl = null;
              crossfadeElapsed = 0;
              currentSeg++;
            }
          } else {
            const el = seg.el;
            const esImagen = seg.tipo === 'imagen';
            const segIni = seg.inicio != null ? Number(seg.inicio) : 0;
            const segFin = seg.fin != null ? Number(seg.fin) : null;
            if (segElapsed <= 1 / 30 + 0.001 && !esImagen) {
              // evitar reset del primer segmento ya pre-reproducido (causaba seek y fotograma negro)
              const cercaIni = Math.abs(el.currentTime - segIni) < 0.12;
              const esPrimerPreroll = currentSeg === 0 && !el.paused && cercaIni && el.readyState >= 2;
              if (!esPrimerPreroll) {
                try { el.currentTime = segIni; } catch (_) {}
                el.play().catch(() => {});
              }
            }
            // solo dibujar si hay frame válido, si no mantener frame anterior para no grabar negro
            const ok = esImagen ? el.complete : el.readyState >= 2;
            if (ok) {
              try { ctx.globalAlpha = 1; ctx.drawImage(el, 0, 0, w, h); } catch (_) {}
              requestFrame();
            }
            const pasadoFin = segFin != null && !esImagen ? el.currentTime >= segFin - 0.05 : false;
            const ended = esImagen ? segElapsed >= seg.duracion : (pasadoFin || segElapsed >= seg.duracion);
            if (ended) {
              if (!esImagen) try { el.pause(); } catch (_) {}
              prevEl = el;
              currentSeg++;
              segElapsed = 0;
              if (currentSeg < segs.length && segs[currentSeg].tipo === 'transicion') {
                const nextIdx = currentSeg + 1;
                if (nextIdx < segs.length && segs[nextIdx].tipo !== 'transicion') {
                  nextEl = segs[nextIdx].el;
                  nextReady = false;
                  if (nextEl.tagName === 'IMG') {
                    nextReady = nextEl.complete;
                  } else {
                    const ini = segs[nextIdx].inicio != null ? Number(segs[nextIdx].inicio) : 0;
                    try {
                      if (Math.abs(nextEl.currentTime - ini) > 0.05) nextEl.currentTime = ini;
                    } catch (_) {}
                    nextEl.play().catch(() => {});
                    const checkReady = () => { nextReady = true; };
                    waitingNextEl = checkReady;
                    if (nextEl.readyState >= 2) {
                      nextReady = true;
                    } else {
                      nextEl.addEventListener('canplay', checkReady, { once: true });
                      nextEl.addEventListener('loadeddata', checkReady, { once: true });
                    }
                  }
                }
                crossfadeElapsed = 0;
              }
            }
          }

          const progress = totalSegs > 0 ? Math.min(99, Math.round(((currentSeg + segElapsed / (segs[currentSeg]?.duracion || 1)) / totalSegs) * 100)) : 0;
          setProgresoDescarga(progress);
          if (!terminado) requestAnimationFrame(loop);
        };

        requestAnimationFrame(loop);
      });
      return resultado;
    } catch (e) {
      console.error('Error al descargar montaje', e);
      mediaEls.forEach(m => { try { document.body.removeChild(m.el); } catch (_) {} });
      try { if (canvas && canvas.parentNode) document.body.removeChild(canvas); } catch (_) {}
      setDescargandoMontaje(false);
      setProgresoDescarga(0);
      return null;
    }
  };

  const idDeFoto = (x) => (x && typeof x === 'object' ? x.capturaId : x);
  const listaFotosCorte = (ct) => {
    const f = fotoPorCorte[String(ct)];
    if (!f) return [];
    const arr = Array.isArray(f) ? f : [f];
    return arr.filter(x => x != null);
  };
  const asignarFotoACorte = (capturaId, dataUrl, figuras, tiempo, soloSiVacio = false, baseDataUrl = null) => {
    const tCap = (tiempo ?? 0) + (clipOrigenRef.current ?? 0);
    let mejor = null, mejorD = Infinity;
    cortes.forEach(ct => { const d = Math.abs(ct - tCap); if (d < mejorD) { mejorD = d; mejor = ct; } });
    if (mejor != null && mejorD <= 10) {
      const k = String(mejor);
      const foto = { capturaId, dataUrl, figuras: Array.isArray(figuras) ? [...figuras] : [], ...(baseDataUrl ? { baseDataUrl } : {}) };
      setFotoPorCorte(prev => {
        const actual = Array.isArray(prev[k]) ? prev[k] : (prev[k] ? [prev[k]] : []);
        if (soloSiVacio && actual.length > 0) return prev;
        return { ...prev, [k]: [...actual.filter(x => idDeFoto(x) !== capturaId), foto] };
      });
    }
  };

  const capturarImagen = () => {
    const v = videoRef.current;
    if (!v) return;
    v.pause();
    setReproduciendo(false);
    const canvas = document.createElement('canvas');
    canvas.width = v.videoWidth;
    canvas.height = v.videoHeight;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
    const nueva = { id: Date.now(), dataUrl: canvas.toDataURL('image/png'), tiempo: v.currentTime };
    setFiguras([]);
    setFiguraSeleccionada(null);
    setCapturaSeleccionada(nueva);
    setCapturaGuardada(null);
    setImgDim(null);
    setHoja('Edición');
  };

  const anadirTriangulo = () => {
    const id = Date.now();
    setFiguras(prev => [...prev, { id, tipo: 'triangulo', x: 0.5, y: 0.5, ancho: 0.06, alto: 0.35, color: '#f97316', opacidad: 0.7, crecimiento: 0.6 }]);
    setFiguraSeleccionada(id);
    if (triAnimRef.current) cancelAnimationFrame(triAnimRef.current);
    triAnimIdRef.current = id;
    triAnimElapsedRef.current = 0;
    triAnimStartRef.current = performance.now();
    const paso = (t) => {
      const v = videoRef.current;
      if (v && !v.paused) {
        triAnimElapsedRef.current += (t - triAnimStartRef.current);
      }
      triAnimStartRef.current = t;
      const p = Math.min(1, triAnimElapsedRef.current / 4000);
      const e = 0.6 + 0.4 * (1 - Math.pow(1 - p, 2.5));
      setFiguras(prev => prev.map(f => f.id === id ? { ...f, crecimiento: e } : f));
      if (p < 1) triAnimRef.current = requestAnimationFrame(paso);
      else triAnimRef.current = null;
    };
    triAnimRef.current = requestAnimationFrame(paso);
  };

  const actualizarFigura = (id, cambios) => {
    setFiguras(prev => prev.map(f => f.id === id ? { ...f, ...cambios } : f));
  };

  // Menú contextual (botón derecho) sobre una figura en la hoja Edición.
  const borrarFiguraMenu = (id) => {
    setFiguras(prev => prev.filter(f => f.id !== id));
    setFiguraSeleccionada(prev => (prev === id ? null : prev));
    setMenuFigura(null);
  };
  const copiarFiguraMenu = (id) => {
    const fig = figuras.find(f => f.id === id);
    if (fig) setFiguraCopiada(fig);
    setMenuFigura(null);
  };

  const clonarFiguraEn = (fig, x, y) => {
    const clon = { ...fig, id: Date.now() + Math.floor(Math.random() * 1000) };
    if (fig.tipo === 'linea' || fig.tipo === 'flecha') {
      const cx0 = ((fig.x1 ?? 0) + (fig.x2 ?? 0)) / 2;
      const cy0 = ((fig.y1 ?? 0) + (fig.y2 ?? 0)) / 2;
      const dx = x - cx0, dy = y - cy0;
      clon.x1 = Math.min(1, Math.max(0, (fig.x1 ?? 0) + dx));
      clon.y1 = Math.min(1, Math.max(0, (fig.y1 ?? 0) + dy));
      clon.x2 = Math.min(1, Math.max(0, (fig.x2 ?? 0) + dx));
      clon.y2 = Math.min(1, Math.max(0, (fig.y2 ?? 0) + dy));
      if (fig.cx != null) { clon.cx = Math.min(1, Math.max(0, fig.cx + dx)); clon.cy = Math.min(1, Math.max(0, fig.cy + dy)); }
    } else if (fig.tipo === 'polilinea' && Array.isArray(fig.puntos) && fig.puntos.length) {
      const cx0 = fig.puntos.reduce((s, p) => s + p.x, 0) / fig.puntos.length;
      const cy0 = fig.puntos.reduce((s, p) => s + p.y, 0) / fig.puntos.length;
      const dx = x - cx0, dy = y - cy0;
      clon.puntos = fig.puntos.map(p => ({ x: Math.min(1, Math.max(0, p.x + dx)), y: Math.min(1, Math.max(0, p.y + dy)) }));
    } else if (fig.tipo === 'circuito' && Array.isArray(fig.elipses) && fig.elipses.length) {
      const cx0 = fig.elipses.reduce((s, el) => s + (el.x ?? 0), 0) / fig.elipses.length;
      const cy0 = fig.elipses.reduce((s, el) => s + (el.y ?? 0), 0) / fig.elipses.length;
      const dx = x - cx0, dy = y - cy0;
      clon.elipses = fig.elipses.map(el => ({ ...el, x: Math.min(1, Math.max(0, (el.x ?? 0) + dx)), y: Math.min(1, Math.max(0, (el.y ?? 0) + dy)) }));
    } else {
      clon.x = Math.min(1, Math.max(0, x));
      clon.y = Math.min(1, Math.max(0, y));
    }
    return clon;
  };
  const agrandarFiguraMenu = (id, factor = 1.25) => {
    setFiguras(prev => prev.map(f => {
      if (f.id !== id) return f;
      const c = { ...f };
      if (f.tipo === 'texto') {
        c.fontSize = Math.min(0.5, (f.fontSize ?? 0.06) * factor);
      } else if (f.tipo === 'linea' || f.tipo === 'flecha') {
        c.grosor = (f.grosor ?? 0.005) * factor;
      } else if (f.tipo === 'circuito') {
        if (Array.isArray(f.elipses)) c.elipses = f.elipses.map(el => ({ ...el, rx: (el.rx ?? 0.08) * factor, ry: (el.ry ?? 0.08) * factor }));
        c.grosor = (f.grosor ?? 0.005) * factor;
      } else if (f.tipo === 'polilinea') {
        c.grosor = (f.grosor ?? 0.006) * factor;
      } else {
        c.ancho = Math.min(1, (f.ancho ?? 0.1) * factor);
        c.alto = Math.min(1, (f.alto ?? 0.1) * factor);
        if (f.grosor != null) c.grosor = f.grosor * factor;
      }
      return c;
    }));
    setMenuFigura(null);
  };
  const cambiarColorFiguraMenu = (id, color) => {
    actualizarFigura(id, { color });
    setMenuFigura(null);
  };

  const anadirCircuito = () => {
    const id = Date.now();
    const final = [{ x: 0.2, y: 0.5 }, { x: 0.4, y: 0.5 }, { x: 0.6, y: 0.5 }, { x: 0.8, y: 0.5 }];
    const cx = 0.5, cy = 0.5;
    setFiguras(prev => [...prev, { id, tipo: 'circuito', elipses: final.map(() => ({ x: cx, y: cy, rx: 0, ry: 0 })), color: '#38bdf8', opacidad: 1, grosor: 0.005 }]);
    setFiguraSeleccionada(id);
    if (circuitoAnimRef.current) cancelAnimationFrame(circuitoAnimRef.current);
    const t0 = performance.now();
    const paso = (t) => {
      const p = Math.min(1, (t - t0) / 1000);
      const e = 1 - Math.pow(1 - p, 3);
      setFiguras(prev => prev.map(f => {
        if (f.id !== id) return f;
        return { ...f, elipses: final.map((fin, i) => ({ x: cx + (fin.x - cx) * e, y: cy + (fin.y - cy) * e, rx: 0.08 * e, ry: 0.08 * e })) };
      }));
      if (p < 1) circuitoAnimRef.current = requestAnimationFrame(paso);
      else circuitoAnimRef.current = null;
    };
    circuitoAnimRef.current = requestAnimationFrame(paso);
  };

  const anadirCirculo = () => {
    const id = Date.now();
    setFiguras(prev => [...prev, { id, tipo: 'circulo', x: 0.5, y: 0.5, ancho: 0.2, alto: 0.2, color: '#38bdf8', opacidad: 0.5, crecimiento: 0, rot: 0, grosor: 0.005 }]);
    setFiguraSeleccionada(id);
  };

  const anadirCirculoHueco = () => {
    const id = Date.now();
    setFiguras(prev => [...prev, { id, tipo: 'c', x: 0.5, y: 0.5, ancho: 0.1, alto: 0.1, color: '#38bdf8', opacidad: 1, grosor: 0.005, rot: 0, hueco: 90, crecimiento: 1 }]);
    setFiguraSeleccionada(id);
  };

  const anadirTexto = () => {
    const id = Date.now();
    setFiguras(prev => [...prev, { id, tipo: 'texto', x: 0.5, y: 0.5, fontSize: 0.06, color: '#ffffff', opacidad: 1, texto: 'Texto', negrita: false }]);
    setFiguraSeleccionada(id);
  };

  const anadirLinea = () => {
    const id = Date.now();
    const x1 = 0.3;
    const y1 = 0.5;
    const x2 = 0.7;
    const y2 = 0.5;
    setFiguras(prev => [...prev, { id, tipo: 'linea', x1, y1, x2: x1, y2: y1, color: '#38bdf8', opacidad: 1, grosor: 0.005 }]);
    setFiguraSeleccionada(id);
    if (lineaAnimRef.current) cancelAnimationFrame(lineaAnimRef.current);
    const t0 = performance.now();
    const paso = (t) => {
      const p = Math.min(1, (t - t0) / 1000);
      const e = 1 - Math.pow(1 - p, 3);
      setFiguras(prev => prev.map(f => f.id === id ? { ...f, x2: x1 + (x2 - x1) * e, y2: y1 + (y2 - y1) * e } : f));
      if (p < 1) lineaAnimRef.current = requestAnimationFrame(paso);
      else lineaAnimRef.current = null;
    };
    lineaAnimRef.current = requestAnimationFrame(paso);
  };

  const anadirFlecha = () => {
    const id = Date.now();
    const x1 = 0.25;
    const y1 = 0.5;
    const x2 = 0.75;
    const y2 = 0.5;
    const cx = (x1 + x2) / 2;
    const cy = (y1 + y2) / 2;
    setFiguras(prev => [...prev, { id, tipo: 'flecha', x1, y1, x2, y2, cx, cy, color: '#38bdf8', opacidad: 1, grosor: 0.005, discontinuo: false, cabeza: 1, crecimiento: 0 }]);
    setFiguraSeleccionada(id);
    if (flechaAnimRef.current) cancelAnimationFrame(flechaAnimRef.current);
    const t0 = performance.now();
    const paso = (t) => {
      const p = Math.min(1, (t - t0) / 1000);
      const e = 1 - Math.pow(1 - p, 3);
      setFiguras(prev => prev.map(f => f.id === id ? { ...f, crecimiento: e } : f));
      if (p < 1) flechaAnimRef.current = requestAnimationFrame(paso);
      else flechaAnimRef.current = null;
    };
    flechaAnimRef.current = requestAnimationFrame(paso);
  };

  const anadirPolilinea = () => {
    if (modoPolilinea) {
      if (puntosPolilinea.length >= 2) {
        const id = Date.now();
        setFiguras(prev => [...prev, { id, tipo: 'polilinea', puntos: puntosPolilinea, color: '#38bdf8', opacidad: 1, grosor: 0.006 }]);
        setFiguraSeleccionada(id);
      }
      setModoPolilinea(false);
      setPuntosPolilinea([]);
    } else {
      setModoPolilinea(true);
      setPuntosPolilinea([]);
      setFiguraSeleccionada(null);
    }
  };

  const puntoImagen = (e) => {
    const svg = svgRef.current;
    if (!svg || !imgDim) return null;
    const pt = svg.createSVGPoint();
    pt.x = e.clientX;
    pt.y = e.clientY;
    const ctm = svg.getScreenCTM();
    if (!ctm) return null;
    const p = pt.matrixTransform(ctm.inverse());
    return { x: p.x / imgDim.w, y: p.y / imgDim.h };
  };

  const svgFigura = (f, dim) => {
    const e = f.crecimiento ?? 1;
    if (e <= 0.001) return '';
    const d = (dim && dim.w != null) ? dim : imgDim;
    const pat = f.rayado
      ? `<defs><pattern id="rayado-${f.id}" patternUnits="userSpaceOnUse" width="7" height="7" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="7" stroke="${f.color}" strokeWidth="4"/></pattern></defs>`
      : '';
    const fill = f.sinRelleno ? 'none' : (f.rayado ? `url(#rayado-${f.id})` : f.color);
    const op = (f.opacidad ?? 0.5) * (f.tipo === 'texto' ? e : 1);
    // El borde se pinta a opacidad completa, igual que en el editor (shapeProps
    // no fija strokeOpacity). Si se le aplica la opacidad de la figura, un
    // trazo del mismo color que el relleno se funde con él y el grosor no se
    // ve en el vídeo que luego se reproduce en Cortes/Montaje. En los círculos
    // "sin relleno" (opacidad 0) el contorno llegaba a desaparecer del todo.
    const strokeOp = 1;
    const common = `fill="${fill}" fill-opacity="${f.sinRelleno ? 0 : op}" stroke="${f.color}" stroke-opacity="${strokeOp}" stroke-width="2"`;

    if (f.tipo === 'polilinea') {
      const pts = f.puntos || [];
      if (pts.length === 0) return '';
      const grosor = (f.grosor || 0.006) * d.h;
      const radio = Math.max(5, grosor * 1.2);
      if (pts.length === 1) {
        return `<circle cx="${pts[0].x * d.w}" cy="${pts[0].y * d.h}" r="${radio * e}" fill="${f.color}" fill-opacity="${f.opacidad ?? 1}" stroke="#ffffff" stroke-width="1"/>`;
      }
      const segLengths = [];
      let totalLen = 0;
      for (let i = 0; i < pts.length - 1; i++) {
        const segLen = Math.hypot((pts[i + 1].x - pts[i].x) * d.w, (pts[i + 1].y - pts[i].y) * d.h);
        segLengths.push(segLen);
        totalLen += segLen;
      }
      const targetLen = totalLen * e;
      let accum = 0;
      const activePts = [`${pts[0].x * d.w},${pts[0].y * d.h}`];
      const activeCircs = [`<circle cx="${pts[0].x * d.w}" cy="${pts[0].y * d.h}" r="${radio * Math.min(1, e * 3)}" fill="${f.color}" fill-opacity="${f.opacidad ?? 1}" stroke="#ffffff" stroke-width="1"/>`];
      for (let i = 0; i < segLengths.length; i++) {
        const seg = segLengths[i];
        if (accum + seg <= targetLen) {
          accum += seg;
          activePts.push(`${pts[i + 1].x * d.w},${pts[i + 1].y * d.h}`);
          activeCircs.push(`<circle cx="${pts[i + 1].x * d.w}" cy="${pts[i + 1].y * d.h}" r="${radio * Math.min(1, Math.max(0, (e - accum / (totalLen || 1)) * 3 + 1))}" fill="${f.color}" fill-opacity="${f.opacidad ?? 1}" stroke="#ffffff" stroke-width="1"/>`);
        } else {
          const rem = targetLen - accum;
          const frac = seg > 0 ? rem / seg : 0;
          const curX = (pts[i].x + (pts[i + 1].x - pts[i].x) * frac) * d.w;
          const curY = (pts[i].y + (pts[i + 1].y - pts[i].y) * frac) * d.h;
          activePts.push(`${curX},${curY}`);
          break;
        }
      }
      const pol = activePts.length > 1 ? `<polyline points="${activePts.join(' ')}" fill="none" stroke="${f.color}" stroke-opacity="${f.opacidad ?? 1}" stroke-width="${grosor}" stroke-linecap="round" stroke-linejoin="round"/>` : '';
      return `${pol}${activeCircs.join('')}`;
    }

    if (f.tipo === 'circuito') {
      const elipses = f.elipses || [{ x: f.x1 ?? 0.2, y: f.y1 ?? 0.5, rx: f.rx1 ?? 0.08, ry: f.ry1 ?? 0.08 }, { x: f.x2 ?? 0.8, y: f.y2 ?? 0.5, rx: f.rx2 ?? 0.08, ry: f.ry2 ?? 0.08 }];
      const grosor = (f.grosor || 0.005) * d.h;
      let parts = '';
      for (let i = 1; i < elipses.length; i++) {
        const a = elipses[i - 1], b = elipses[i];
        const tramo = (f.tramos || [])[i - 1] || {};
        const pa = tramo.angA != null ? puntoEnElipse(a, d, tramo.angA) : interseccionLineaElipse(a, b, d);
        const pb = tramo.angB != null ? puntoEnElipse(b, d, tramo.angB) : interseccionLineaElipse(b, a, d);
        if (!pa || !pb) continue;
        const lineEndX = pa.x + (pb.x - pa.x) * e;
        const lineEndY = pa.y + (pb.y - pa.y) * e;
        parts += `<line x1="${pa.x}" y1="${pa.y}" x2="${lineEndX}" y2="${lineEndY}" stroke="${f.color}" stroke-opacity="${f.opacidad ?? 1}" stroke-width="${grosor}" stroke-linecap="round"/>`;
      }
      elipses.forEach(el => {
        const ex = el.x * d.w, ey = el.y * d.h;
        const erx = (el.rx ?? 0.08) * d.w * e, ery = (el.ry ?? 0.08) * d.h * e;
        const rot = el.rot ?? 270;
        const hueco = el.hueco ?? 110;
        if (erx > 0.001 && ery > 0.001) {
          const a1 = (rot + hueco / 2) * Math.PI / 180;
          const a2 = a1 + (360 - hueco) * Math.PI / 180;
          const x1 = ex + Math.cos(a1) * erx;
          const y1 = ey + Math.sin(a1) * ery;
          const x2 = ex + Math.cos(a2) * erx;
          const y2 = ey + Math.sin(a2) * ery;
          parts += `<path d="M ${x1} ${y1} A ${erx} ${ery} 0 ${360 - hueco > 180 ? 1 : 0} 1 ${x2} ${y2}" fill="none" stroke="${f.color}" stroke-opacity="${f.opacidad ?? 1}" stroke-width="${grosor}" stroke-linecap="round"/>`;
        }
      });
      return parts;
    }

    if (f.tipo === 'flecha') {
      const grosor = (f.grosor || 0.005) * d.h;
      const x1 = f.x1 * d.w;
      const y1 = f.y1 * d.h;
      const x2 = f.x2 * d.w;
      const y2 = f.y2 * d.h;
      const cx = (f.cx ?? (f.x1 + f.x2) / 2) * d.w;
      const cy = (f.cy ?? (f.y1 + f.y2) / 2) * d.h;

      const qcx = (1 - e) * x1 + e * cx;
      const qcy = (1 - e) * y1 + e * cy;
      const q1x = (1 - e) * (1 - e) * x1 + 2 * (1 - e) * e * cx + e * e * x2;
      const q1y = (1 - e) * (1 - e) * y1 + 2 * (1 - e) * e * cy + e * e * y2;

      let tx = (1 - e) * (cx - x1) + e * (x2 - cx);
      let ty = (1 - e) * (cy - y1) + e * (y2 - cy);
      if (Math.hypot(tx, ty) < 1e-6) {
        tx = x2 - x1;
        ty = y2 - y1;
      }
      const ang = Math.atan2(ty, tx);
      const headScale = Math.min(1, e * 2);
      const L = grosor * 6 * headScale * (f.cabeza ?? 1);
      const a = Math.PI / 6;
      const hx1 = q1x - L * Math.cos(ang - a);
      const hy1 = q1y - L * Math.sin(ang - a);
      const hx2 = q1x - L * Math.cos(ang + a);
      const hy2 = q1y - L * Math.sin(ang + a);
      const dash = f.discontinuo ? ` stroke-dasharray="${grosor * 3},${grosor * 2}"` : '';
      const pathStr = `<path d="M ${x1} ${y1} Q ${qcx} ${qcy} ${q1x} ${q1y}" fill="none" stroke="${f.color}" stroke-opacity="${f.opacidad ?? 1}" stroke-width="${grosor}" stroke-linecap="round"${dash}/>`;
      const polyStr = (headScale > 0.05 && L > 0.5) ? `<polygon points="${q1x},${q1y} ${hx1},${hy1} ${hx2},${hy2}" fill="${f.color}" fill-opacity="${f.opacidad ?? 1}"/>` : '';
      return `${pathStr}${polyStr}`;
    }

    if (f.tipo === 'linea') {
      const x1 = f.x1 * d.w, y1 = f.y1 * d.h;
      const x2 = f.x2 * d.w, y2 = f.y2 * d.h;
      const endX = x1 + (x2 - x1) * e;
      const endY = y1 + (y2 - y1) * e;
      return `<line x1="${x1}" y1="${y1}" x2="${endX}" y2="${endY}" stroke="${f.color}" stroke-opacity="${f.opacidad ?? 1}" stroke-width="${(f.grosor || 0.005) * d.h}" stroke-linecap="round"/>`;
    }

    if (f.tipo === 'texto') {
      const x = f.x * d.w;
      const y = f.y * d.h;
      const tam = (f.fontSize || 0.06) * d.h;
      const txt = String(f.texto || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      return `<text x="${x}" y="${y}" font-size="${tam}" fill="${f.color}" fill-opacity="${(f.opacidad ?? 1) * e}" text-anchor="middle" dominant-baseline="central" font-family="Arial, sans-serif" font-weight="${f.negrita ? 800 : 400}">${txt}</text>`;
    }

    if (f.tipo === 'triangulo') {
      const x = f.x * d.w;
      const y = f.y * d.h;
      const ancho = f.ancho * d.w;
      const alto = f.alto * d.h;
      const apexY = y - alto / 2;
      const hh = alto * e;
      const hw = (ancho / 2) * e;
      const baseY = apexY + hh;
      const gradientId = `pilar_${f.id}`;
      const pd = pathTrianguloRedondeado({ x, y: apexY }, { x: x - hw, y: baseY }, { x: x + hw, y: baseY }, Math.min(ancho, alto) * 0.12 * e);
      return `${pat}<defs><linearGradient id="${gradientId}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${f.color}" stop-opacity="${f.opacidad ?? 1}"/><stop offset="100%" stop-color="${f.color}" stop-opacity="${(f.opacidad ?? 1) * 0.35}"/></linearGradient></defs><path d="${pd}" fill="url(#${gradientId})" />`;
    }

    if (f.tipo === 'c') {
      const ex = f.x * d.w;
      const ey = f.y * d.h;
      const erx = (f.ancho / 2) * d.w * e;
      const ery = (f.alto / 2) * d.h * e;
      const hueco = f.hueco ?? 90;
      const rot = f.rot ?? 0;
      const a1 = (rot + hueco / 2) * Math.PI / 180;
      const a2 = a1 + (360 - hueco) * Math.PI / 180;
      const x1 = ex + Math.cos(a1) * erx;
      const y1 = ey + Math.sin(a1) * ery;
      const x2 = ex + Math.cos(a2) * erx;
      const y2 = ey + Math.sin(a2) * ery;
      const large = (360 - hueco) > 180 ? 1 : 0;
      const sw = (f.grosor ?? 0.005) * d.h;
      return `<path d="M ${x1} ${y1} A ${erx} ${ery} 0 ${large} 1 ${x2} ${y2}" fill="none" stroke="${f.color}" stroke-opacity="${f.opacidad ?? 1}" stroke-width="${sw}" stroke-linecap="round"/>`;
    }

    if (f.tipo === 'cuadrado' && Array.isArray(f.puntos) && f.puntos.length >= 3) {
      const dash = f.discontinuo ? ' stroke-dasharray="6,4"' : '';
      const cx = f.puntos.reduce((s, p) => s + p.x, 0) / f.puntos.length;
      const cy = f.puntos.reduce((s, p) => s + p.y, 0) / f.puntos.length;
      const pts = f.puntos.map(p => (cx + (p.x - cx) * e) * d.w + ',' + (cy + (p.y - cy) * e) * d.h).join(' ');
      const swSq = (f.grosor != null) ? f.grosor * d.h : 2;
       return pat + '<polygon points="' + pts + '" fill="' + fill + '" fill-opacity="' + (f.sinRelleno ? 0 : op) + '" stroke="' + f.color + '" stroke-opacity="' + strokeOp + '" stroke-width="' + swSq + '"' + dash + '/>';
    }
    if (f.tipo === 'cuadrado') {
      const x = f.x * d.w;
      const y = f.y * d.h;
      const w = (f.ancho ?? 0.1) * d.w * e;
      const h = (f.alto ?? 0.1) * d.h * e;
      const rot = f.rot ? ` transform="rotate(${f.rot} ${x} ${y})"` : '';
      const swSq2 = (f.grosor != null) ? f.grosor * d.h : 2;
       return `${pat}<rect x="${x - w / 2}" y="${y - h / 2}" width="${w}" height="${h}"${rot} fill="${fill}" fill-opacity="${f.sinRelleno ? 0 : op}" stroke="${f.color}" stroke-opacity="${strokeOp}" stroke-width="${swSq2}"/>`;
    }

    if (f.tipo === 'cilindro') {
       const cx = f.x * d.w;
       const cy = f.y * d.h;
       const w = (f.ancho ?? 0.12) * d.w;
       const fullH = (f.alto ?? 0.2) * d.h;
       const h = fullH * e;
       const r = Math.max(2, w * 0.18);
       const topY = cy - fullH / 2;
       const botY = topY + h;
       const left = cx - w / 2;
       const fill = f.sinRelleno ? 'none' : (f.rayado ? `url(#rayado-${f.id})` : f.color);
       const op = (f.opacidad ?? 0.5) * (f.tipo === 'texto' ? e : 1);
       const sw = (f.grosor != null) ? f.grosor * d.h : 2;
       const dash = f.discontinuo ? ' stroke-dasharray="6,4"' : '';
       const body = `<rect x="${left}" y="${topY}" width="${w}" height="${h}" fill="${fill}" fill-opacity="${f.sinRelleno ? 0 : op}" stroke="none"/>`;
       const bottom = (e >= 0.99) ? `<ellipse cx="${cx}" cy="${botY}" rx="${w / 2}" ry="${r}" fill="${fill}" fill-opacity="${f.sinRelleno ? 0 : Math.min(1, op + 0.25)}" stroke="none"/>` : '';
       return `${bottom}${body}`;
     }

     const cx = f.x * d.w;
     const cy = f.y * d.h;
     const rx = (f.ancho * d.w / 2) * e;
    const ry = (f.alto * d.h / 2) * e;
    if (rx <= 0.001 || ry <= 0.001) return '';
    const rot = f.rot ? ` transform="rotate(${f.rot} ${cx} ${cy})"` : '';
    const sw = f.sinRelleno ? 1 : Math.max(1, (f.grosor ?? 0.005) * d.h);
    const strokeColor = f.sinRelleno ? '#ffffff' : f.color;
    const dash = (!f.sinRelleno && f.discontinuo) ? ' stroke-dasharray="6,4"' : '';
    return `${pat}<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}"${rot} fill="${fill}" fill-opacity="${f.sinRelleno ? 0 : op}" stroke="${strokeColor}" stroke-opacity="${strokeOp}" stroke-width="${sw}"${dash}/>`;
  };

  const generarVideo = async (figurasFn, fondoDataUrl, w, h, onProgress) => {
    // Con tope: una imagen que no carga ni falla dejaba la preparación
    // colgada para siempre con el botón pillado al 0%.
    const cargarImg = (src) => new Promise((res, rej) => {
      const im = new Image();
      let fin = false;
      const ok = (v) => { if (fin) return; fin = true; res(v); };
      const mal = (e) => { if (fin) return; fin = true; rej(e); };
      im.onload = () => ok(im);
      im.onerror = mal;
      im.src = src;
      setTimeout(() => mal(new Error('timeout imagen')), 15000);
    });
    const fondo = await cargarImg(fondoDataUrl);
    // 25 fps, igual que muestrea la descarga: a 30 fps el re-muestreo 30→25
    // hace un tirón rítmico cada 5 fotogramas.
    const totalFrames = 100;
    const frameDuration = 1000 / 25;
    // Progreso sin re-render por fotograma (React durante la grabación
    // compite con el dibujado y también mete tirones).
    let ultimoPT = 0;
    const emitP = (p) => {
      const ahora = performance.now();
      if (p < 100 && ahora - ultimoPT < 240) return;
      ultimoPT = ahora;
      if (onProgress) onProgress(p);
    };
    const cuadros = [];
    for (let i = 0; i <= totalFrames; i++) {
      const t = Math.min(4000, i * frameDuration);
      const partes = figurasFn(t) || '';
      let imgCuadro = null;
      if (partes) {
        const svgStr = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${partes}</svg>`;
        const url = URL.createObjectURL(new Blob([svgStr], { type: 'image/svg+xml;charset=utf-8' }));
        try { imgCuadro = await cargarImg(url); }
        catch (_) { imgCuadro = null; }
        finally { URL.revokeObjectURL(url); }
      }
      cuadros.push(imgCuadro);
      if (imgCuadro) { try { imgCuadro.decode && await imgCuadro.decode().catch(() => {}); } catch (_) {} }
      emitP(Math.round((i / totalFrames) * 50));
      await new Promise(r => setTimeout(r, 0));
    }
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    const stream = canvas.captureStream(25);
    const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9') ? 'video/webm;codecs=vp9' : 'video/webm';
    const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 2500000 });
    const chunks = [];
    rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    await new Promise((resRec, rejRec) => {
      rec.onstop = () => { try { stream.getTracks().forEach(t => t.stop()); } catch (_) {} resRec(); };
      rec.onerror = rejRec;
      rec.start();
      let idx = 0;
      // Compensa el drift de setTimeout: si un tick se atrasa, el siguiente
      // se recorta en lugar de acumular → fotogramas cada 40 ms reales.
      let proximoAt = performance.now() + frameDuration;
      const drawNext = () => {
        try { ctx.drawImage(fondo, 0, 0, w, h); } catch (_) {}
        if (idx < cuadros.length && cuadros[idx]) {
          try { ctx.drawImage(cuadros[idx], 0, 0, w, h); } catch (_) {}
        }
        idx++;
        emitP(50 + Math.round((idx / (totalFrames + 1)) * 45));
        if (idx <= totalFrames) {
          const retraso = Math.max(0, proximoAt - performance.now());
          proximoAt += frameDuration;
          setTimeout(drawNext, retraso);
        } else {
          emitP(95);
          try { rec.stop(); } catch (e) { rejRec(e); }
        }
      };
      drawNext();
    });
    if (onProgress) onProgress(100);
    return { url: URL.createObjectURL(new Blob(chunks, { type: 'video/webm' })), duracion: (totalFrames + 1) / 25 };
  };

  const animarElipses = async () => {
    if (!capturaSeleccionada || !imgDim || figuras.length === 0) return;
    setExportando(true);
    try {
      const w = imgDim.w;
      const h = imgDim.h;
      const totalFrames = 120;

      const frameImages = [];
      for (let i = 0; i <= totalFrames; i++) {
        const t = i / totalFrames;
        const p = Math.min(1, Math.max(0, (t * 4000 - 200) / 3600));
        const e = 1 - Math.pow(1 - p, 3);
        const figAnim = figuras.map(f => ({ ...f, crecimiento: e }));
        const svgStr = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><image href="${capturaSeleccionada.dataUrl}" width="${w}" height="${h}"/>${figAnim.map(f => svgFigura(f, { w, h })).join('')}</svg>`;
        const blob = new Blob([svgStr], { type: 'image/svg+xml;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const img = await new Promise((res, rej) => {
          const im = new Image();
          im.onload = () => { URL.revokeObjectURL(url); res(im); };
          im.onerror = () => { URL.revokeObjectURL(url); rej(new Error('SVG load error')); };
          im.src = url;
        });
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        const cx = c.getContext('2d');
        cx.drawImage(img, 0, 0, w, h);
        frameImages.push(cx.getImageData(0, 0, w, h));
      }

      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext('2d');
      const stream = canvas.captureStream(0);
      const videoTrack = stream.getVideoTracks()[0];
      const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9') ? 'video/webm;codecs=vp9' : 'video/webm';
      const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 5000000 });
      const chunks = [];
      rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
      rec.onstop = () => {
        stream.getTracks().forEach(t => t.stop());
        const blob = new Blob(chunks, { type: mime });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `animacion.webm`;
        a.click();
        URL.revokeObjectURL(url);
        setExportando(false);
      };

      rec.start();
      const frameMs = 1000 / 30;
      let frameIdx = 0;

      const iv = setInterval(() => {
        if (frameIdx < frameImages.length) {
          ctx.putImageData(frameImages[frameIdx], 0, 0);
          videoTrack.requestFrame();
          frameIdx++;
        } else if (frameIdx === frameImages.length) {
          frameIdx++;
          ctx.putImageData(frameImages[frameImages.length - 1], 0, 0);
          videoTrack.requestFrame();
        } else {
          clearInterval(iv);
          ctx.putImageData(frameImages[frameImages.length - 1], 0, 0);
          videoTrack.requestFrame();
          setTimeout(() => {
            try { rec.stop(); } catch (e) { setExportando(false); }
          }, 500);
        }
      }, frameMs);
      setTimeout(() => { try { if (rec.state === 'recording') rec.stop(); } catch (e) {} }, 15000);
    } catch (e) {
      setExportando(false);
    }
  };

  const guardarCaptura = async () => {
    if (!capturaSeleccionada || !imgDim || exportando) return;
    setExportando(true);
    setProgresoVideo(0);
    try {
      const fondoLimpio = capturaSeleccionada.baseDataUrl || capturaSeleccionada.dataUrl;
      const svgStr = `<svg xmlns="http://www.w3.org/2000/svg" width="${imgDim.w}" height="${imgDim.h}" viewBox="0 0 ${imgDim.w} ${imgDim.h}"><image href="${fondoLimpio}" width="${imgDim.w}" height="${imgDim.h}"/>${figuras.map(f => svgFigura(f, imgDim)).join('')}</svg>`;
      const blob = new Blob([svgStr], { type: 'image/svg+xml;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const img = new Image();
      await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = url; });
      const canvas = document.createElement('canvas');
      canvas.width = imgDim.w;
      canvas.height = imgDim.h;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const nueva = canvas.toDataURL('image/png');
      URL.revokeObjectURL(url);
      setProgresoVideo(10);
      let videoUrl = null;
      let duracionAnim = 4;
      try {
        const figurasFn = (t) => {
          const p = Math.min(1, Math.max(0, (t - 200) / 3600));
          const e = 1 - Math.pow(1 - p, 3);
          return figuras.map(f => ({ ...f, crecimiento: e })).map(f => svgFigura(f, imgDim)).join('');
        };
        const gv = await generarVideo(figurasFn, fondoLimpio, imgDim.w, imgDim.h, (p) => setProgresoVideo(p));
        videoUrl = gv.url;
        duracionAnim = gv.duracion || 4;
        try { videoDataUrlCacheRef.current.set(videoUrl, await videoBlobADataUrl(videoUrl)); } catch (_) {}
      } catch (e) {
        console.error('Error al generar el video de la captura', e);
        setAviso('No se pudo generar el vídeo de la animación. Se ha guardado la imagen.');
      }
      const nuevoId = Date.now() + Math.floor(Math.random() * 1000);
      const figurasCopia = normalizarFiguras(figuras);
      const previa = (capturas || []).find(c => c && c.id === capturaSeleccionada.id);
      const urlVieja = previa ? previa.videoUrl : null;
      const idFinal = previa ? previa.id : nuevoId;
      const nuevaEntrada = { id: idFinal, dataUrl: nueva, baseDataUrl: fondoLimpio, videoUrl, duracion: 4, duracionAnim, figuras: figurasCopia, tiempo: capturaSeleccionada.tiempo, insertarEn: capturaSeleccionada.tiempo ?? 0 };
      if (previa) setCapturas(prev => prev.map(c => c && c.id === previa.id ? nuevaEntrada : c));
      else setCapturas(prev => [...(prev || []), nuevaEntrada]);
      if (urlVieja && urlVieja !== videoUrl && urlVieja.startsWith('blob:')) {
        const sigueEnUso = filasMontaje.some(f => f.videoUrl === urlVieja);
        if (!sigueEnUso) { try { URL.revokeObjectURL(urlVieja); } catch (_) {} }
      }
      setCapturaGuardada({ id: idFinal, dataUrl: nueva, videoUrl, duracion: 4, figuras: figurasCopia, tiempo: capturaSeleccionada.tiempo });
      setCapturaSeleccionada(nuevaEntrada);
      asignarFotoACorte(idFinal, nueva, figurasCopia, capturaSeleccionada.tiempo, false, fondoLimpio);
      setPreviewMontaje(prev => {
        if (!prev || !prev.anims || !prev.anims.length || !videoUrl) return prev;
        if (!urlVieja || !prev.anims.some(a => a.src === urlVieja)) return prev;
        const nuevas = prev.anims.map(a => a.src === urlVieja ? { ...a, src: videoUrl, id: idFinal, dur: duracionAnim } : a);
        return { ...prev, anims: nuevas };
      });
      return { id: idFinal, videoUrl, tiempo: capturaSeleccionada.tiempo, duracionAnim };
    } catch (e) {
      console.error('Error al guardar la captura', e);
    } finally {
      setExportando(false);
      setProgresoVideo(0);
    }
  };

  const componerImagenEditada = (dataUrl, figs) => new Promise((resolve) => {
    try {
      if (!dataUrl) { resolve(null); return; }
      const lista = Array.isArray(figs) ? figs : [];
      const img = new Image();
      img.onload = () => {
        try {
          const w = img.naturalWidth || 0, h = img.naturalHeight || 0;
          if (!w || !h) { resolve(dataUrl); return; }
          const dim = { w, h };
          const partes = lista.map((f) => svgFigura(f, dim)).filter(Boolean);
          if (partes.length === 0) { resolve(dataUrl); return; }
          const svgStr = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><image href="${dataUrl}" width="${w}" height="${h}"/>${partes.join('')}</svg>`;
          const blob = new Blob([svgStr], { type: 'image/svg+xml;charset=utf-8' });
          const url = URL.createObjectURL(blob);
          const im2 = new Image();
          im2.onload = () => {
            try {
              const canvas = document.createElement('canvas');
              canvas.width = w; canvas.height = h;
              canvas.getContext('2d').drawImage(im2, 0, 0);
              URL.revokeObjectURL(url);
              resolve(canvas.toDataURL('image/png'));
            } catch (e) { URL.revokeObjectURL(url); resolve(dataUrl); }
          };
          im2.onerror = () => { URL.revokeObjectURL(url); resolve(dataUrl); };
          im2.src = url;
        } catch (e) { resolve(dataUrl); }
      };
      img.onerror = () => resolve(null);
      img.src = dataUrl;
    } catch (e) { resolve(null); }
  });

  useEffect(() => {
    const onFsChange = () => {
      const v = videoRef.current;
      if (v && document.fullscreenElement === v) {
        document.exitFullscreen();
        const container = document.getElementById('video-container');
        if (container) container.requestFullscreen();
        return;
      }
      if (!document.fullscreenElement) {
        setIsFullscreen(false);
        if (v) { v.style.maxHeight = '60vh'; v.style.borderRadius = '12px'; v.style.border = '1px solid #334155'; }
      } else {
        setIsFullscreen(true);
        if (v) { v.style.maxHeight = '100vh'; v.style.borderRadius = '0'; v.style.border = 'none'; }
      }
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  useEffect(() => {
    const onKey = (e) => {
      if ((e.key === 'Delete' || e.key === 'Del') && figuraSeleccionada) {
        setFiguras(prev => prev.filter(f => f.id !== figuraSeleccionada));
        setFiguraSeleccionada(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [figuraSeleccionada]);

  return (
    <main style={{ display: 'flex', flexDirection: 'column', minHeight: '100vh' }}>
      <div style={{ display: 'flex', gap: '0.5rem', padding: '1.5rem 2rem 0', borderBottom: '1px solid #1e293b' }}>
        {hojas.map(h => (
          <button
            key={h}
            onClick={() => setHoja(h)}
            style={{
              background: hoja === h ? '#1e293b' : 'transparent',
              border: '1px solid #334155',
              borderBottom: hoja === h ? '2px solid #38bdf8' : '1px solid #334155',
              borderRadius: '10px 10px 0 0',
              padding: '0.6rem 1.5rem',
              fontFamily: 'Inter, sans-serif',
              fontWeight: 800,
              fontSize: '0.95rem',
              color: hoja === h ? '#ffffff' : '#94a3b8',
              textTransform: 'uppercase',
              letterSpacing: '0.05em',
              cursor: 'pointer'
            }}
          >
            {h}
          </button>
        ))}
      </div>
      {false ? (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '1.5rem', padding: '2rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.75rem', background: '#1e293b', border: '1px solid #334155', borderRadius: '12px', padding: '0.8rem 1.5rem', cursor: 'pointer' }}>
              <span style={{ fontFamily: 'Inter, sans-serif', fontWeight: 700, color: '#e2e8f0' }}>ARCHIVO:</span>
              <input
                type="file"
                accept="video/*"
                style={{ display: 'none' }}
                onChange={handleFile}
              />
              <span style={{ fontFamily: 'Inter, sans-serif', fontWeight: 700, color: '#38bdf8', maxWidth: '260px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {archivo ? archivo.name : '-'}
              </span>
            </label>
            {archivo && (
              <button
                onClick={() => {
                  if (videoUrl) URL.revokeObjectURL(videoUrl);
                  if (clipTimerRef.current) { clearTimeout(clipTimerRef.current); clipTimerRef.current = null; }
                  clipMainRef.current = null;
                  clipResumeRef.current = null;
                  setClipActivo(null);
                  prevTiempoRef.current = 0;
                  corteCargadoRef.current = null;
                  clipOrigenRef.current = null;
                  setArchivo(null);
                  setVideoUrl('');
                  setProgreso(0);
                  setReproduciendo(false);
                }}
                style={{ background: '#dc2626', border: 'none', borderRadius: '12px', padding: '0.8rem 1.2rem', fontFamily: 'Inter, sans-serif', fontWeight: 800, fontSize: '0.85rem', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', cursor: 'pointer' }}
              >
                Eliminar
              </button>
            )}
          </div>
          {videoUrl && (
            <>
              <div id="video-container" style={{ position: 'relative', maxWidth: '75%' }}>
                <video
                  ref={videoRef}
                  muted
                  controls
                  controlsList="nofullscreen"
                  src={videoUrl}
                  onClick={togglePlay}
                  onPlay={() => setReproduciendo(true)}
                  onPause={() => setReproduciendo(false)}
                  onLoadedMetadata={(e) => {
                    fijarDuracion(e.currentTarget);
                    const r = clipResumeRef.current;
                    if (r) {
                      clipResumeRef.current = null;
                      try { e.currentTarget.currentTime = r.t; } catch (_) {}
                      e.currentTarget.play().catch(() => {});
                    }
                  }}
                  onTimeUpdate={(e) => {
                    const v = e.currentTarget;
                    const d = v.duration || 0;
                    setDuracion(d);
                    const t = v.currentTime;
                    if (clipMainRef.current || clipResumeRef.current) { setProgreso(d ? t / d : 0); return; }
                    if (t > prevTiempoRef.current) {
                      const cl = capturas.find(c => c.videoUrl && c.insertarEn != null && prevTiempoRef.current < c.insertarEn && t >= c.insertarEn);
                      if (cl) {
                        const hasta = cl.insertarEn + (cl.duracion || 4);
                        prevTiempoRef.current = hasta;
                        clipMainRef.current = { t: cl.insertarEn, hasta, src: videoUrl };
                        setClipActivo(cl);
                        setReproduciendo(true);
                        
                        // Pausar video principal y guardarlo en el punto de insercion
                        v.pause();
                        v.currentTime = cl.insertarEn;
                        
                        // Crossfade: fade out main, fade in overlay
                        v.style.opacity = '0';
                        setClipOverlayUrl(cl.videoUrl);
                        clipOverlayFadeRef.current = true;
                        
                        setTimeout(() => {
                          const overlay = clipOverlayRef.current;
                          if (overlay) {
                            overlay.style.opacity = '1';
                            overlay.play().catch(() => {});
                          }
                        }, 50);
                        
                        return;
                      }
                    }
                    prevTiempoRef.current = t;
                    setProgreso(d ? t / d : 0);
                  }}
                  onEnded={(e) => {
                    const v = e.currentTarget;
                    if (clipTimerRef.current) { clearTimeout(clipTimerRef.current); clipTimerRef.current = null; }
                    if (clipMainRef.current || clipActivo) {
                      const r = clipMainRef.current;
                      const overlay = clipOverlayRef.current;
                      
                      if (r) {
                        prevTiempoRef.current = r.hasta;
                        clipMainRef.current = null;
                        setClipActivo(null);
                        
                        // Crossfade
                        if (overlay) overlay.style.opacity = '0';
                        clipOverlayFadeRef.current = false;
                        
                        setTimeout(() => {
                          v.style.opacity = '1';
                          setClipOverlayUrl(null);
                          v.play().catch(() => {});
                          setReproduciendo(true);
                        }, 300);
                      } else {
                        if (overlay) overlay.style.opacity = '0';
                        clipOverlayFadeRef.current = false;
                        v.style.opacity = '1';
                        setClipActivo(null);
                        setClipOverlayUrl(null);
                        setReproduciendo(false);
                        setProgreso(1);
                      }
                      return;
                    }
                    setReproduciendo(false);
                    setProgreso(1);
                    if (clipTimerRef.current) { clearTimeout(clipTimerRef.current); clipTimerRef.current = null; }
                  }}
                  onError={(e) => {
                    const v = e.currentTarget;
                    if (clipTimerRef.current) { clearTimeout(clipTimerRef.current); clipTimerRef.current = null; }
                    if (clipMainRef.current || clipActivo) {
                      const r = clipMainRef.current;
                      const overlay = clipOverlayRef.current;
                      
                      if (r) {
                        prevTiempoRef.current = r.hasta;
                        clipMainRef.current = null;
                        setClipActivo(null);
                        
                        if (overlay) overlay.style.opacity = '0';
                        clipOverlayFadeRef.current = false;
                        
                        setTimeout(() => {
                          v.style.opacity = '1';
                          setClipOverlayUrl(null);
                          v.play().catch(() => {});
                          setReproduciendo(true);
                        }, 300);
                      } else {
                        if (overlay) overlay.style.opacity = '0';
                        clipOverlayFadeRef.current = false;
                        v.style.opacity = '1';
                        setClipActivo(null);
                        setClipOverlayUrl(null);
                      }
                    }
                  }}
                  style={{ width: '100%', maxHeight: '60vh', objectFit: 'contain', borderRadius: '12px', background: '#000000', border: '1px solid #334155', transition: 'opacity 0.3s ease' }}
                />
                {clipOverlayUrl && (
                  <video
                    ref={clipOverlayRef}
                    muted
                    playsInline
                    src={clipOverlayUrl}
                    onPlay={() => setReproduciendo(true)}
                    onPause={() => setReproduciendo(false)}
                    onEnded={() => {
                      const vv = videoRef.current;
                      const overlay = clipOverlayRef.current;
                      const r = clipMainRef.current;
                      if (!r || !vv) return;
                      
                      // Preparar retorno
                      prevTiempoRef.current = r.hasta;
                      clipMainRef.current = null;
                      setClipActivo(null);
                      
                      // Crossfade: overlay fade out, main fade in
                      if (overlay) overlay.style.opacity = '0';
                      clipOverlayFadeRef.current = false;
                      
                      // Esperar a que termine la transicion CSS del overlay
                      setTimeout(() => {
                        vv.style.opacity = '1';
                        setClipOverlayUrl(null);
                        // El video principal ya esta pausado en la posicion correcta
                        vv.play().catch(() => {});
                        setReproduciendo(true);
                      }, 300);
                    }}
                    style={{ position: 'absolute', top: 0, left: 0, width: '100%', maxHeight: '60vh', objectFit: 'contain', borderRadius: '12px', background: '#000000', opacity: clipOverlayFadeRef.current ? 1 : 0, transition: 'opacity 0.3s ease', pointerEvents: 'none' }}
                  />
                )}
                <div style={{ position: 'absolute', top: '8px', right: '8px', display: 'flex', alignItems: 'center', gap: '6px', zIndex: 3 }}>
                {exportando && (
                  <button
                    onClick={() => { cancelarVideoRef.current = true; }}
                    title="Cancelar exportación"
                    style={{ background: 'rgba(220,38,38,0.9)', border: 'none', borderRadius: '8px', padding: '0.3rem 0.6rem', cursor: 'pointer', color: '#ffffff', fontSize: '0.8rem', fontWeight: 800 }}
                  >
                    Cancelar
                  </button>
                )}
                <button
                  onClick={() => {
                    const container = document.getElementById('video-container');
                    if (!container) return;
                    if (!document.fullscreenElement) {
                      container.requestFullscreen?.() || container.webkitRequestFullscreen?.();
                    } else {
                      document.exitFullscreen?.() || document.webkitExitFullscreen?.();
                    }
                  }}
                  title="Pantalla completa"
                  style={{ background: 'rgba(255,255,255,0.15)', border: 'none', borderRadius: '8px', padding: '0.3rem 0.5rem', cursor: 'pointer', color: '#ffffff', fontSize: '0.85rem' }}
                >
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#ffffff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    {isFullscreen ? (
                      <><polyline points="4 14 10 14 10 20" /><polyline points="20 10 14 10 14 4" /><line x1="14" y1="10" x2="21" y2="3" /><line x1="3" y1="21" x2="10" y2="14" /></>
                    ) : (
                      <><polyline points="15 3 21 3 21 9" /><polyline points="9 21 3 21 3 15" /><line x1="21" y1="3" x2="14" y2="10" /><line x1="3" y1="21" x2="10" y2="14" /></>
                    )}
                  </svg>
                </button>
                </div>

              </div>
                <div style={{ display: 'flex', gap: '0.75rem', marginTop: '1rem', alignItems: 'center' }}>
                  <button
                    onClick={togglePlay}
                    style={{ background: reproduciendo ? '#f59e0b' : '#16a34a', border: 'none', borderRadius: '12px', padding: '0.7rem 1.5rem', fontFamily: 'Inter, sans-serif', fontWeight: 800, fontSize: '0.9rem', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', cursor: 'pointer', flexShrink: 0 }}
                  >
                    {reproduciendo ? 'PAUSA' : 'PLAY'}
                  </button>
                  <button
                    onClick={capturarImagen}
                    style={{ display: 'inline-flex', alignItems: 'center', flexShrink: 0, background: '#8b5cf6', border: 'none', borderRadius: '12px', padding: '0.7rem 1.2rem', cursor: 'pointer' }}
                    title="Capturar imagen"
                  >
                    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#ffffff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1 2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
                      <circle cx="12" cy="13" r="4" />
                    </svg>
                  </button>
                  <input
                    value={nombreVideo}
                    onChange={(e) => setNombreVideo(e.target.value)}
                    placeholder="Nombre del vídeo"
                    title="Nombre del vídeo que se genera"
                    style={{ background: '#0f172a', border: '1px solid #334155', borderRadius: '12px', padding: '0.7rem 1rem', color: '#e2e8f0', fontSize: '0.8rem', fontFamily: 'Inter, sans-serif', outline: 'none', maxWidth: '200px', minWidth: 0, flex: '1 1 auto' }}
                  />
                  <button
                    onClick={() => {
                      const name = nombreVideo.trim() || (archivo ? archivo.name.replace(/\.[^.]+$/, '') : 'video');
                      exportarVideo(name);
                    }}
                    title="Descargar vídeo"
                    style={{ display: 'inline-flex', alignItems: 'center', flexShrink: 0, background: '#16a34a', border: 'none', borderRadius: '12px', padding: '0.7rem 1.2rem', cursor: 'pointer' }}
                  >
                    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#ffffff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                      <polyline points="7 10 12 15 17 10" />
                      <line x1="12" y1="15" x2="12" y2="3" />
                    </svg>
                  </button>
                  {exportando && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexShrink: 0, minWidth: '140px' }}>
                      <div style={{ flex: 1, height: '8px', background: 'var(--bg-secondary, #1e293b)', borderRadius: '4px', overflow: 'hidden' }}>
                        <div style={{ width: `${progresoExport}%`, height: '100%', background: '#22c55e', borderRadius: '4px' }} />
                      </div>
                      <span style={{ color: '#22c55e', fontWeight: 800, fontSize: '0.8rem', fontFamily: 'var(--font-mono, monospace)' }}>{progresoExport}%</span>
                    </div>
                  )}
                </div>

                {capturas.length > 0 && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem', marginTop: '1.5rem' }}>
                    {capturas.map((c, i) => (
                      <div key={c.id} style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
                        <div style={{ position: 'relative' }}>
                          {(c.videoUrl && c.insertarEn == null) ? (
                            <video
                              src={c.videoUrl}
                              muted
                              controls
                              playsInline
                              preload="metadata"
                              draggable
                              onDragStart={(e) => { e.dataTransfer.setData('text/plain', String(c.id)); e.dataTransfer.effectAllowed = 'move'; }}
                              onClick={(e) => e.stopPropagation()}
                              title="Clip 2s (arrástralo a la línea de tiempo)"
                              style={{ width: '160px', borderRadius: '8px', border: '1px solid #16a34a', background: '#000000', cursor: 'grab' }}
                            />
                          ) : (
                            <img
                              src={c.imagenEditada || c.dataUrl}
                              alt={`Captura ${i + 1}`}
                              onClick={() => {
                                setFiguras(normalizarFiguras(c.figuras));
                                setFiguraSeleccionada(null);
                                setCapturaSeleccionada(c);
                                setCapturaGuardada(null);
                                setImgDim(null);
                                setHoja('Edición');
                              }}
                              style={{ width: '160px', borderRadius: '8px', border: '1px solid #334155', cursor: 'pointer' }}
                            />
            )}
            <button
                            onClick={() => eliminarCaptura(c.id)}
                            title="Eliminar captura"
                            style={{ position: 'absolute', top: '4px', right: '4px', width: '22px', height: '22px', background: '#dc2626', border: 'none', borderRadius: '6px', color: '#ffffff', fontWeight: 900, fontSize: '0.9rem', lineHeight: '22px', textAlign: 'center', cursor: 'pointer', padding: '0' }}
                          >
                            ×
                          </button>
                        </div>
                        {c.videoUrl && (
                          <button
                            onClick={() => {
                              setCapturas(prev => prev.map(x => x.id === c.id ? { ...x, insertarEn: c.tiempo } : x));
                            }}
                            title={c.insertarEn != null ? 'Ya insertado en su punto' : 'Insertar video en el punto de su captura original'}
                            style={{ background: c.insertarEn != null ? '#16a34a' : '#0f172a', border: `1px solid #16a34a`, borderRadius: '8px', padding: '0.4rem 0.6rem', fontFamily: 'Inter, sans-serif', fontWeight: 700, fontSize: '0.7rem', color: c.insertarEn != null ? '#ffffff' : '#16a34a', textTransform: 'uppercase', letterSpacing: '0.04em', cursor: 'pointer' }}
                          >
                            {c.insertarEn != null ? 'Insertado' : 'Insertar'}
                          </button>
                        )}
                        {(() => {
                          const cortesAsignados = cortes.filter(ct => listaFotosCorte(ct).some(x => idDeFoto(x) === c.id));
                          return cortesAsignados.length > 0 ? (
                            <span style={{ fontFamily: 'var(--font-mono, JetBrains Mono, monospace)', fontWeight: 700, fontSize: '0.65rem', color: '#38bdf8', textAlign: 'center' }}>
                              {cortesAsignados.map(ct => formatoTiempo(ct)).join(', ')}
                            </span>
                          ) : null;
                        })()}
                        <span style={{ fontFamily: 'var(--font-mono, JetBrains Mono, monospace)', fontWeight: 700, fontSize: '0.7rem', color: '#94a3b8', textAlign: 'center' }}>
                          {c.nombre ? `${c.nombre} · ` : ''}{formatoTiempo(c.tiempo)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
            </>
          )}
        </div>
      ) : hoja === 'Base de datos' ? (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '1rem', padding: '2rem' }}>
          <input
            ref={bdFileRef}
            type="file"
            accept=".json,application/json"
            style={{ display: 'none' }}
            onChange={(e) => { importarMontaje(e.target.files && e.target.files[0]); e.target.value = ''; }}
          />
            <div style={{ display: 'flex', gap: '1rem', width: '100%', alignItems: 'flex-start', flexWrap: 'wrap' }}>
            <div style={{ width: '100%', maxWidth: '800px', flex: '1 1 520px' }}>
            <input
              ref={bdVideoRef}
              type="file"
              accept="video/*"
              style={{ display: 'none' }}
              onChange={async (e) => {
                const original = e.target.files && e.target.files[0];
                e.target.value = '';
                const tgt = bdVideoTargetRef.current;
                if (!original || !tgt) return;
                const f = await prepararVideoSinAudio(original);
                if (!f) return;
                const url = URL.createObjectURL(f);
                if (tgt.kind === 'new') {
                  setVideosBD(prev => [...prev, { id: Date.now() + Math.floor(Math.random() * 1000000), nombre: f.name, videoUrl: url, blob: f }]);
                } else                 if (tgt.kind === 'arc') {
                  const nid = Date.now() + Math.floor(Math.random() * 1000000);
                  setVideosBD(prev => [...prev, { id: nid, nombre: f.name, videoUrl: url, blob: f, oculto: true }]);
                  setArchivosBD(prev => prev.map(x => x.id === tgt.id ? { ...x, videoRef: { kind: 'bd', id: nid } } : x));
                } else if (tgt.kind === 'bd') {
                  setVideosBD(prev => prev.map(x => x.id === tgt.id ? { ...x, videoUrl: url, key: null, nombre: f.name, blob: f } : x));
                } else {
                  setCapturas(prev => prev.map(c => c && c.id === tgt.id ? { ...c, videoUrl: url } : c));
                }
                cargarVideoEnCortes(url, f.name, f);
                copiarVideoAlServidor(f);
                bdVideoTargetRef.current = null;
              }}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: '0.5rem' }}>
              <button
                onClick={async () => {
                  if (!window.confirm('¿Limpiar la hoja Base de datos? Se eliminarán los registros, los vídeos, las animaciones, las capturas y las notas cargadas. Esta acción no se puede deshacer.')) return;
                  setArchivosBD([]);
                  setVideosBD([]);
                  setNotasVoz([]);
                  setCapturas([]);
                  setFilasMontaje([]);
                  setPreviewMontaje(null);
                  try { localStorage.removeItem('preview_anim'); } catch (_) {}
                  await limpiarBaseDeDatos();
                }}
                title="Borra los registros, vídeos, animaciones, capturas y notas de la hoja Base de datos"
                style={{ background: '#dc2626', border: 'none', borderRadius: '8px', padding: '0.45rem 0.9rem', fontFamily: 'Inter, sans-serif', fontWeight: 700, fontSize: '0.8rem', color: '#ffffff', cursor: 'pointer' }}
              >
                Limpiar base de datos
              </button>
            </div>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontFamily: 'Inter, sans-serif' }}>
              <thead>
                <tr style={{ background: 'rgba(14,165,233,0.15)' }}>
                   <th style={{ border: '1px solid #334155', padding: '0.6rem 1rem', textAlign: 'center', fontWeight: 800, fontSize: '0.85rem', color: '#ffffff', width: '180px' }}>DATOS</th>
                   <th style={{ border: '1px solid #334155', padding: '0.6rem 1rem', textAlign: 'center', fontWeight: 800, fontSize: '0.85rem', color: '#ffffff' }}>VIDEO</th>
                </tr>
              </thead>
              <tbody>
                {archivosBD.map(a => (
                  <tr key={'arc_' + a.id}>
                    <td style={{ border: '1px solid #334155', padding: '0.5rem 1rem', textAlign: 'left' }}>
                      <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'center' }}>
                        <span style={{ fontSize: '1.1rem' }}>📁</span>
                        <span style={{ color: '#e2e8f0', fontWeight: 700, fontSize: '0.75rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '220px', marginLeft: '0.5rem' }}>{a.nombre}</span>
                        <button onClick={() => { if (window.confirm('¿Eliminar este registro?')) setArchivosBD(prev => prev.filter(x => x.id !== a.id)); }} title="Quitar registro" style={{ background: '#dc2626', border: 'none', borderRadius: '6px', color: '#ffffff', fontWeight: 900, fontSize: '0.7rem', width: '20px', height: '20px', cursor: 'pointer', lineHeight: 1 }}>×</button>
                      </div>
                    </td>
                    <td style={{ border: '1px solid #334155', padding: '0.5rem 1rem', textAlign: 'center' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                        <select
                          value=""
                          title="Elegir vídeo del archivo"
                          onChange={(e) => {
                            const val = e.target.value;
                            e.target.value = '';
                            if (!val) return;
                            if (val === '__file__') { bdVideoTargetRef.current = { kind: 'arc', id: a.id }; bdVideoRef.current?.click(); return; }
                            const [kind, rid] = val.split(':');
                            const nid = Number(rid);
                            setArchivosBD(prev => prev.map(x => x.id === a.id ? { ...x, videoRef: { kind, id: nid } } : x));
                            if (kind === 'bd') {
                              const vv = videosBD.find(x => x.id === nid);
                              if (vv) cargarVideoEnCortes(vv.videoUrl, vv.nombre || 'video', vv.blob);
                            } else {
                              const cc = (capturas || []).find(x => x && x.id === nid);
                              if (cc) cargarVideoEnCortes(cc.videoUrl, `Animación ${formatoTiempo(cc.tiempo ?? 0)}`);
                            }
                          }}
                          style={{ background: '#0f172a', border: '1px solid #334155', borderRadius: '6px', padding: '0.25rem 0.4rem', color: '#e2e8f0', fontSize: '0.7rem', fontFamily: 'Inter, sans-serif', outline: 'none', cursor: 'pointer', maxWidth: '150px' }}
                        >
      <option value="">Vídeo…</option>
      <option value="__file__">📁 Del PC…</option>
                          {videosBD.length > 0 && (
                            <optgroup label="Vídeos PC">
                              {videosBD.map(x => <option key={'abd_' + x.id} value={'bd:' + x.id}>{x.nombre || 'video'}</option>)}
                            </optgroup>
                          )}
    </select>
                        {(() => {
                          const ref = a.videoRef;
                          if (!ref) return null;
                          const nombre = ref.kind === 'bd'
                            ? ((videosBD.find(x => x.id === ref.id) || {}).nombre || '')
                            : formatoTiempo((((capturas || []).find(x => x && x.id === ref.id) || {}).tiempo ?? 0));
                          return nombre ? <span style={{ color: '#e2e8f0', fontWeight: 700, fontSize: '0.75rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '220px', marginLeft: '2.5rem' }}>{nombre}</span> : null;
                        })()}
                      </div>
                    </td>
                  </tr>
                ))}
                    {videosBD.filter(v => !v.oculto).map(v => (
                      <tr key={'bd_' + v.id}>
                        <td style={{ border: '1px solid #334155', padding: '0.5rem 1rem', textAlign: 'left' }}>
                          <div style={{ display: 'flex', gap: '0.4rem', justifyContent: 'flex-start', alignItems: 'center' }}>
                            {selectorCargar()}
                            <button
                              onClick={() => {
                                if (window.confirm('¿Eliminar este vídeo?')) setVideosBD(prev => prev.filter(x => x.id !== v.id));
                              }}
                              title="Eliminar vídeo"
                              style={{ background: '#dc2626', border: 'none', borderRadius: '6px', color: '#ffffff', fontWeight: 900, fontSize: '0.8rem', width: '24px', height: '24px', cursor: 'pointer', lineHeight: 1 }}
                            >×</button>
                          </div>
                        </td>
                        <td onClick={(e) => { if (e.target.closest('button')) return; setSelVideoBD(prev => prev === 'bd_' + v.id ? null : 'bd_' + v.id); }} title="Seleccionar vídeo" style={{ border: '1px solid #334155', padding: '0.5rem 1rem', textAlign: 'center', cursor: 'pointer', background: selVideoBD === 'bd_' + v.id ? 'rgba(250,204,21,0.25)' : 'transparent' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', justifyContent: 'flex-start', marginBottom: '0.3rem' }}>
                            <div style={{ color: '#e2e8f0', fontWeight: 700, fontSize: '0.75rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '200px' }}>{v.nombre} {offsetCortes.off1 != null ? 'off1=' + offsetCortes.off1 + '¦' : ''} seg2={offsetCortes.seg2 != null ? offsetCortes.seg2 : '—'}</div>
                            <button onClick={() => { bdVideoTargetRef.current = { kind: 'bd', id: v.id }; bdVideoRef.current?.click(); }} title="Anclar vídeo del PC" style={{ background: '#0ea5e9', border: 'none', borderRadius: '6px', color: '#ffffff', fontWeight: 900, fontSize: '0.75rem', width: '24px', height: '22px', cursor: 'pointer', lineHeight: 1, flexShrink: 0 }}>📌</button>
                            {selectorVideoPin('bd', v.id)}
                          </div>
                           <div style={{ color: '#e2e8f0', fontSize: '0.75rem', fontFamily: 'var(--font-mono, monospace)', wordBreak: 'break-all' }}>{v.nombre}</div>
                        </td>
                      </tr>
                    ))}
                    <tr>
                      <td style={{ border: '1px solid #334155', padding: '0.5rem 1rem', textAlign: 'left' }}>
                        {selectorCargar()}
                      </td>
                      <td style={{ border: '1px solid #334155', padding: '0.5rem 1rem', textAlign: 'left' }}>
                      </td>
                    </tr>
              </tbody>
            </table>
            </div>
            {avisoCopia && (
              <div
                title={avisoCopia.texto}
                style={{
                  flex: '0 1 280px',
                  minWidth: '200px',
                  background: avisoCopia.estado === 'ok' ? 'rgba(34,197,94,0.12)' : avisoCopia.estado === 'mal' ? 'rgba(220,38,38,0.12)' : 'rgba(56,189,248,0.12)',
                  border: '1px solid ' + (avisoCopia.estado === 'ok' ? '#22c55e' : avisoCopia.estado === 'mal' ? '#dc2626' : '#38bdf8'),
                  borderRadius: '10px',
                  padding: '0.7rem 0.9rem',
                  fontFamily: 'Inter, sans-serif',
                  fontSize: '0.8rem',
                  fontWeight: 700,
                  lineHeight: 1.35,
                  color: avisoCopia.estado === 'ok' ? '#4ade80' : avisoCopia.estado === 'mal' ? '#f87171' : '#7dd3fc'
                }}
              >
                {avisoCopia.estado === 'copiando' ? '… ' : avisoCopia.estado === 'ok' ? '✓ ' : '⚠ '}
                {avisoCopia.texto}
              </div>
            )}
            </div>
        </div>
      ) : hoja === 'Cortes' ? (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '1rem', padding: '2rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.75rem', background: '#1e293b', border: '1px solid #334155', borderRadius: '12px', padding: '0.8rem 1.5rem', cursor: 'pointer' }}>
              <span style={{ fontFamily: 'Inter, sans-serif', fontWeight: 700, color: '#e2e8f0' }}>CARGAR VIDEO:</span>
              <input
                type="file"
                accept="video/*"
                style={{ display: 'none' }}
                onChange={async (e) => {
                  const original = e.target.files && e.target.files[0];
                  if (!original) return;
                  const file = await prepararVideoSinAudio(original);
                  if (!file) return;
                  const prevUrl = cortesVideoUrl || videoUrlCortes;
                  if (prevUrl) URL.revokeObjectURL(prevUrl);
                  const url = URL.createObjectURL(file);
                  cargarVideoEnCortes(url, file.name, file);
                  setOffsetCortes({ off1: null, off2: null, seg2: null });
                  corteCargadoRef.current = null;
                }}
              />
              <span style={{ fontFamily: 'Inter, sans-serif', fontWeight: 700, color: '#38bdf8', maxWidth: '260px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {cortesArchivo ? cortesArchivo.name : '-'}
              </span>
            </label>
            {cortesArchivo && (
              <button
                onClick={() => {
                  const prevUrl = cortesVideoUrl || videoUrlCortes;
                  if (prevUrl) URL.revokeObjectURL(prevUrl);
                  setCortesArchivo(null);
                  setCortesVideoUrl('');
                  setArchivoCortes(null);
                  setVideoUrlCortes('');
                  setOffsetCortes({ off1: null, off2: null, seg2: null });
                  corteCargadoRef.current = null;
                }}
                style={{ background: '#dc2626', border: 'none', borderRadius: '12px', padding: '0.8rem 1.2rem', fontFamily: 'Inter, sans-serif', fontWeight: 800, fontSize: '0.85rem', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', cursor: 'pointer' }}
              >
                ELIMINAR
              </button>
            )}
            <button
              onClick={() => exportarCortes()}
              title="Guarda todos los cortes en un archivo .json que se puede cargar en la hoja Base de datos"
              style={{ background: '#22c55e', border: 'none', borderRadius: '12px', padding: '0.8rem 1.5rem', fontFamily: 'Inter, sans-serif', fontWeight: 800, fontSize: '0.85rem', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', cursor: 'pointer', flexShrink: 0 }}
            >
              GUARDAR
            </button>

          </div>
          {cortesVideoUrl && (
            <div style={{ display: 'flex', flexDirection: 'row', gap: '1rem', width: '100%', maxWidth: '1400px', alignItems: 'flex-start' }}>
              <div id="cortes-video-wrap" style={{ position: 'relative', display: 'flex', flexDirection: 'column', gap: '0.5rem', flex: '1 1 0', minWidth: 0 }}>
                <video
                  ref={videoRefCortes}
                  src={cortesVideoUrl}
                  muted
                  controls
                  playsInline
                  preload="metadata"
                  onLoadedMetadata={(e) => { fijarDuracion(e.currentTarget); if (corteCargadoRef.current == null) { try { e.currentTarget.currentTime = 0; } catch (_) {} corteCargadoRef.current = true; } }}
                  onTimeUpdate={(e) => { setTiempoCortes(e.currentTarget.currentTime || 0); setDurCortes(e.currentTarget.duration || 0); }}
                  style={{ width: '100%', borderRadius: '12px', background: '#000000', border: '1px solid #334155' }}
                />
                <div className="barra-cortes" style={{ display: 'flex', flexDirection: 'row', justifyContent: 'center', gap: '2rem', alignItems: 'center' }}>
                  <button
                    onClick={() => { const el = document.getElementById('cortes-video-wrap'); if (!el) return; if (!document.fullscreenElement) { el.requestFullscreen?.() || el.webkitRequestFullscreen?.(); } else { document.exitFullscreen?.() || document.webkitExitFullscreen?.(); } }}
                    title="Pantalla completa"
                    style={{ background: '#334155', border: 'none', borderRadius: '12px', padding: '0.7rem 1.2rem', fontFamily: 'Inter, sans-serif', fontWeight: 800, fontSize: '0.85rem', color: '#ffffff', cursor: 'pointer', flexShrink: 0 }}
                  >
                    FULL
                  </button>
                  <span style={{ fontFamily: 'monospace', fontWeight: 800, fontSize: '1rem', color: '#ffffff', background: '#1e293b', border: '1px solid #334155', borderRadius: '8px', padding: '0.5rem 0.8rem', whiteSpace: 'nowrap' }}>
                    {String(Math.floor(tiempoCortes / 60)).padStart(2, '0')}:{String(Math.floor(tiempoCortes % 60)).padStart(2, '0')} / {String(Math.floor(durCortes / 60)).padStart(2, '0')}:{String(Math.floor(durCortes % 60)).padStart(2, '0')}
                  </span>
                  <button
                    onClick={() => { const v = videoRefCortes.current; if (!v) return; try { v.currentTime = Math.max(0, v.currentTime - 5); } catch (_) {} }}
                    title="Retroceder 5 segundos"
                    style={{ background: '#0ea5e9', border: 'none', borderRadius: '12px', padding: '0.7rem 1.2rem', fontFamily: 'Inter, sans-serif', fontWeight: 800, fontSize: '0.85rem', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', cursor: 'pointer', flexShrink: 0 }}
                  >
                    −5 SEG
                  </button>
                  <button
                    onClick={() => { const v = videoRefCortes.current; if (!v) return; try { v.currentTime = Math.min(v.duration || Infinity, v.currentTime + 5); } catch (_) {} }}
                    title="Avanzar 5 segundos"
                    style={{ background: '#0ea5e9', border: 'none', borderRadius: '12px', padding: '0.7rem 1.2rem', fontFamily: 'Inter, sans-serif', fontWeight: 800, fontSize: '0.85rem', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', cursor: 'pointer', flexShrink: 0 }}
                  >
                    +5 SEG
                  </button>
                  <button
                    onClick={() => {
                      const v = videoRefCortes.current;
                      if (!v) return;
                      const t = v.currentTime || 0;
                      const existe = cortes.some(c => Math.abs(c - t) < 0.3);
                      if (existe) return;
                      setCortes(prev => [...prev, t].sort((a, b) => a - b));
                    }}
                  style={{ background: '#ef4444', border: 'none', borderRadius: '12px', padding: '0.7rem 1.5rem', fontFamily: 'Inter, sans-serif', fontWeight: 800, fontSize: '0.85rem', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', cursor: 'pointer', flexShrink: 0 }}
                  >
                    Corte
                  </button>
                </div>
              </div>
              {cortes.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', flex: '0 0 auto', width: '380px' }}>
                  {(() => {
                    const ord = [...cortes].sort((a, b) => b - a);
                    const accionDeCorte = (ct) => {
                      const k = String(ct);
                      if (accionCortes[k]) return String(accionCortes[k]).trim();
                      return String(nombreCortes[k] || '').split('(')[0].trim();
                    };
                    const accionesCortes = [...new Set(ord.map(accionDeCorte).filter(Boolean))].sort();
                    // Texto ya escrito en los cortes: se ofrece como sugerencia al nombrar otro corte.
                    const sugerenciasCorte = [...new Set(ord.flatMap((ct) => {
                      const k = String(ct);
                      return [nombreCortes[k], accionCortes[k]]
                        .map((v) => String(v ?? '').trim())
                        .filter(Boolean);
                    }))];
                    const visibles = (filtroAccionCortes && filtroAccionCortes !== '__notas__') ? ord.filter((ct) => accionDeCorte(ct) === filtroAccionCortes) : ord;
                    return (
                    <>
                    <datalist id="sugerencias-nombre-corte">
                      {sugerenciasCorte.map((s) => <option key={s} value={s} />)}
                    </datalist>
                    <select
                      value={filtroAccionCortes}
                      onChange={(e) => setFiltroAccionCortes(e.target.value)}
                      onClick={(e) => e.stopPropagation()}
                      title="Filtrar los cortes por tipo de acción"
                      style={{ background: '#0f172a', border: '1px solid #334155', borderRadius: '8px', padding: '0.4rem 0.5rem', color: '#e2e8f0', fontFamily: 'Inter, sans-serif', fontWeight: 700, fontSize: '0.8rem', cursor: 'pointer', outline: 'none', width: '100%' }}
                    >
                      <option value="">TODAS LAS ACCIONES ({ord.length})</option>
                      {notasVoz.length > 0 && (
                        <option value="__notas__" style={{ color: '#eab308' }}>NOTAS ({notasVoz.length})</option>
                      )}
                      {accionesCortes.map((a) => (
                        <option key={a} value={a}>{a} ({ord.filter((ct) => accionDeCorte(ct) === a).length})</option>
                      ))}
                    </select>
                    {filtroAccionCortes === '__notas__' ? (
                      notasVoz.length ? (
                        <NotasVozPanel
                          notas={notasVoz}
                          onSeekMinuto={seekMinutoNota}
                          onAjustarMinuto={ajustarMinutoNota}
                          onError={(msg) => setAviso(msg)}
                          onCambiarTexto={cambiarTextoNota}
                          getMarcada={(n) => !!corteNumAzul[claveNumNota(n)]}
                          onClickNumero={(n) => {
                            const k = claveNumNota(n);
                            if (corteNumAzul[k]) { toggleCorteNumAzul(k); return; }
                            toggleCorteNumAzul(k);
                            pasarNotaAMontaje(n);
                          }}
                        />
                      ) : (
                        <span style={{ color: '#94a3b8', fontSize: '0.75rem', padding: '0.2rem 0.4rem' }}>Sin notas</span>
                      )
                    ) : (
                    <>
                    {visibles.length === 0 && (
                      <span style={{ color: '#94a3b8', fontSize: '0.75rem', padding: '0.2rem 0.4rem' }}>Ningún corte con esa acción</span>
                    )}
                    {visibles.map((ct) => {
                    const i = ord.indexOf(ct);
                    return (
                      <div key={`corte-${ct}`} onClick={() => { setSelPeriodo(`${ct}-ini`); if (videoRefCortes.current) videoRefCortes.current.currentTime = Math.max(0, ct); }} title="Ir a este punto del vídeo" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', background: '#1e293b', border: '1px solid #334155', borderRadius: '8px', padding: '0.45rem 0.6rem', cursor: 'pointer', flexWrap: 'nowrap', overflowX: 'auto', maxWidth: '100%' }}>
                        <span
                          onClick={(e) => {
                            e.stopPropagation();
                            if (corteNumAzul['c' + ct]) { toggleCorteNumAzul('c' + ct); return; }
                            toggleCorteNumAzul('c' + ct);
                            pasarCortesAMontaje([ct]);
                          }}
                          title={corteNumAzul['c' + ct] ? 'Pulsar para quitar el círculo azul' : 'Pulsar para marcar el corte y Pasarlo a Montaje'}
                          style={{ width: '22px', height: '22px', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, cursor: 'pointer', borderRadius: '50%', fontWeight: 900, fontSize: '0.75rem', background: corteNumAzul['c' + ct] ? '#38bdf8' : 'transparent', color: corteNumAzul['c' + ct] ? '#0f172a' : '#e2e8f0' }}
                        >{ord.length - i}</span>
                        <span style={{ color: '#ffffff', fontWeight: 700, fontSize: '0.75rem', fontFamily: 'var(--font-mono, monospace)', whiteSpace: 'nowrap' }}>
                          <span onClick={(e) => { e.stopPropagation(); setSelPeriodo(`${ct}-ini`); if (videoRefCortes.current) videoRefCortes.current.currentTime = Math.max(0, ct); }} title="Ir al inicio del periodo" style={{ cursor: 'pointer', color: selPeriodo === `${ct}-ini` ? '#ef4444' : '#ffffff', textDecoration: selPeriodo === `${ct}-ini` ? 'underline' : 'none' }}>{formatoTiempo(ct)}</span> <span style={{ color: '#64748b', margin: '0 0.25rem' }}>—</span> <span onClick={(e) => { e.stopPropagation(); const fin = ct + (duracionCortes[String(ct)] ?? 15); setSelPeriodo(`${ct}-fin`); if (videoRefCortes.current) videoRefCortes.current.currentTime = Math.max(0, fin); }} title="Ir al final del periodo" style={{ cursor: 'pointer', color: selPeriodo === `${ct}-fin` ? '#ef4444' : '#ffffff', textDecoration: selPeriodo === `${ct}-fin` ? 'underline' : 'none' }}>{formatoTiempo(ct + (duracionCortes[String(ct)] ?? 15))}</span>
                        </span>
                        <input
                          value={nombreCortes[String(ct)] ?? ''}
                          onChange={(e) => { const v = e.target.value; setNombreCortes(prev => ({ ...prev, [String(ct)]: v })); }}
                          onClick={(e) => e.stopPropagation()}
                          list="sugerencias-nombre-corte"
                          placeholder="Nombre"
                          title="Escribe para ver sugerencias de los nombres/acciones ya usados en otros cortes"
                          style={{ flex: 1, minWidth: '110px', background: '#0f172a', border: '1px solid #334155', borderRadius: '6px', padding: '0.3rem 0.5rem', color: '#e2e8f0', fontSize: '0.75rem', fontFamily: 'Inter, sans-serif', outline: 'none' }}
                        />
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.2rem' }}>
                          <button onClick={(e) => { e.stopPropagation(); const k = String(ct); const dur = duracionCortes[k] ?? 15; if (selPeriodo === `${k}-fin`) { const nd = Math.max(1, dur - 1); setDuracionCortes(prev => ({ ...prev, [k]: nd })); if (videoRefCortes.current) videoRefCortes.current.currentTime = Math.max(0, ct + nd); return; } const nuevo = Math.max(0, ct - 1); if (nuevo === ct || cortes.includes(nuevo)) return; const nk = String(nuevo); const nd = (ct + dur) - nuevo; setCortes(prev => prev.map((x) => x === ct ? nuevo : x)); setSelPeriodo(`${nuevo}-ini`); setDuracionCortes(prev => { const c = { ...prev }; delete c[k]; c[nk] = nd; return c; }); setNombreCortes(prev => { const c = { ...prev }; if (k in c) { c[nk] = c[k]; delete c[k]; } return c; }); setAccionCortes(prev => { const c = { ...prev }; if (k in c) { c[nk] = c[k]; delete c[k]; } return c; }); setCortesEditados(prev => { const c = { ...prev }; if (k in c) { c[nk] = c[k]; delete c[k]; } return c; }); setFotoPorCorte(prev => { const c = { ...prev }; if (k in c) { c[nk] = c[k]; delete c[k]; } return c; }); if (videoRefCortes.current) videoRefCortes.current.currentTime = Math.max(0, nuevo); }} title="Retroceder el inicio del corte 1s (fin fijo)" style={{ background: '#f97316', color: '#fff', fontWeight: 900, fontSize: '0.7rem', border: 'none', borderRadius: '4px', width: '20px', height: '20px', cursor: 'pointer', lineHeight: 1 }}>-</button>
                          <button onClick={(e) => { e.stopPropagation(); const k = String(ct); const dur = duracionCortes[k] ?? 15; if (selPeriodo === `${k}-fin`) { const nd = dur + 1; setDuracionCortes(prev => ({ ...prev, [k]: nd })); if (videoRefCortes.current) videoRefCortes.current.currentTime = Math.max(0, ct + nd); return; } const nuevo = ct + 1; const nd = (ct + dur) - nuevo; if (nd < 1 || cortes.includes(nuevo)) return; const nk = String(nuevo); setCortes(prev => prev.map((x) => x === ct ? nuevo : x)); setSelPeriodo(`${nuevo}-ini`); setDuracionCortes(prev => { const c = { ...prev }; delete c[k]; c[nk] = nd; return c; }); setNombreCortes(prev => { const c = { ...prev }; if (k in c) { c[nk] = c[k]; delete c[k]; } return c; }); setAccionCortes(prev => { const c = { ...prev }; if (k in c) { c[nk] = c[k]; delete c[k]; } return c; }); setCortesEditados(prev => { const c = { ...prev }; if (k in c) { c[nk] = c[k]; delete c[k]; } return c; }); setFotoPorCorte(prev => { const c = { ...prev }; if (k in c) { c[nk] = c[k]; delete c[k]; } return c; }); if (videoRefCortes.current) videoRefCortes.current.currentTime = Math.max(0, nuevo); }} title="Avanzar el inicio del corte 1s (fin fijo)" style={{ background: '#22c55e', color: '#fff', fontWeight: 900, fontSize: '0.7rem', border: 'none', borderRadius: '4px', width: '20px', height: '20px', cursor: 'pointer', lineHeight: 1 }}>+</button>
                          <button onClick={(e) => { e.stopPropagation(); if (window.confirm('¿Borrar este corte?')) borrarCorte(ct); }} title="Borrar este corte" style={{ background: '#dc2626', color: '#fff', fontWeight: 900, fontSize: '0.8rem', border: 'none', borderRadius: '4px', width: '20px', height: '20px', cursor: 'pointer', lineHeight: 1 }}>×</button>
                        </div>
                      </div>
                    );
                    })}
                    </>
                    )}
                    </>
                    );
                  })()}
                </div>
              )}
            </div>
          )}
        </div>
      ) : hoja === 'Edición' ? (
        <div ref={editorRef} style={{ flex: 1, position: 'relative', display: 'flex' }}>
          {menuFigura && (
            <>
              <div onClick={() => setMenuFigura(null)} style={{ position: 'fixed', inset: 0, zIndex: 999 }} />
              <div onClick={(e) => e.stopPropagation()} style={{ position: 'fixed', left: menuFigura.x, top: menuFigura.y, zIndex: 1000, background: '#1e293b', border: '1px solid #334155', borderRadius: '10px', padding: '0.5rem', display: 'flex', flexDirection: 'column', gap: '0.35rem', minWidth: '150px', boxShadow: '0 8px 24px rgba(0,0,0,0.4)' }}>
                <button onClick={() => copiarFiguraMenu(menuFigura.id)} style={{ background: '#334155', border: 'none', borderRadius: '8px', padding: '0.45rem 0.7rem', color: '#e2e8f0', fontFamily: 'Inter, sans-serif', fontWeight: 700, fontSize: '0.8rem', cursor: 'pointer', textAlign: 'left' }}>Copiar</button>
                <button onClick={(e) => { e.stopPropagation(); borrarFiguraMenu(menuFigura.id); }} style={{ background: '#dc2626', border: 'none', borderRadius: '8px', padding: '0.45rem 0.7rem', color: '#ffffff', fontFamily: 'Inter, sans-serif', fontWeight: 700, fontSize: '0.8rem', cursor: 'pointer', textAlign: 'left' }}>Borrar</button>
                <button onClick={() => agrandarFiguraMenu(menuFigura.id)} style={{ background: '#0ea5e9', border: 'none', borderRadius: '8px', padding: '0.45rem 0.7rem', color: '#ffffff', fontFamily: 'Inter, sans-serif', fontWeight: 700, fontSize: '0.8rem', cursor: 'pointer', textAlign: 'left' }}>Agrandar</button>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: '0.25rem', marginTop: '0.2rem' }}>
                  {colores.map(c => (
                    <button key={c} onClick={() => cambiarColorFiguraMenu(menuFigura.id, c)} title={c} style={{ width: '18px', height: '18px', background: c, borderRadius: '4px', border: '1px solid #475569', cursor: 'pointer', padding: 0 }} />
                  ))}
                </div>
              </div>
            </>
          )}
          {capturaSeleccionada && (
            <div style={{ position: 'absolute', top: '1rem', right: '1.5rem', display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '0.4rem', zIndex: 10 }}>
              <button
                onClick={() => {
                  const el = editorRef.current;
                  if (!el) return;
                  if (!document.fullscreenElement) {
                    el.requestFullscreen?.() || el.webkitRequestFullscreen?.();
                  } else {
                    document.exitFullscreen?.() || document.webkitExitFullscreen?.();
                  }
                }}
                title="Pantalla completa"
                style={{ background: '#facc15', border: 'none', borderRadius: '12px', padding: '0.7rem', cursor: 'pointer', color: '#ffffff', fontSize: '0.85rem', zIndex: 11, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}
              >
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#ffffff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  {fotoCompleta ? (
                    <><polyline points="4 14 10 14 10 20" /><polyline points="20 10 14 10 14 4" /><line x1="14" y1="10" x2="21" y2="3" /><line x1="3" y1="21" x2="10" y2="14" /></>
                  ) : (
                    <><polyline points="15 3 21 3 21 9" /><polyline points="9 21 3 21 3 15" /><line x1="21" y1="3" x2="14" y2="10" /><line x1="3" y1="21" x2="10" y2="14" /></>
                  )}
                </svg>
              </button>
              <button
                onClick={async () => {
                  const r = await guardarCaptura();
                  if (!r || !r.videoUrl) return;
                  const base = cortesVideoUrl || videoUrlCortes || videoUrl;
                  const t = Math.max(0, r.tiempo ?? 0);
                  deseaPlayPreviewRef.current = true;
                  setFasePreview('base');
                  prevTPreviewRef.current = null;
                  limpiarTimerAnim();
                  animMostradasRef.current.clear(); animActualRef.current = null;
                  if (base) {
                    const linea = filasMontaje.find(f => f.inicio != null && f.fin != null && t >= f.inicio && t <= f.fin);
                    const ini = linea ? linea.inicio : t;
                    const fin = linea ? linea.fin : t + 4;
                    const conceptoLinea = (linea && linea.concepto) || '';
                    const previas = (capturas || [])
                      .filter(c => c && c.videoUrl && c.tiempo != null && c.tiempo >= ini && c.tiempo <= fin)
                      .map(c => ({ src: c.videoUrl, en: c.tiempo, dur: c.duracionAnim || 4, id: c.id }));
                    const nuevaAnim = { src: r.videoUrl, en: t, dur: r.duracionAnim || 4, id: r.id };
                    const ixR = previas.findIndex(a => String(a.id) === String(r.id));
                    if (ixR >= 0) previas[ixR] = nuevaAnim; else previas.push(nuevaAnim);
                    previas.sort((a, b) => a.en - b.en);
                    setPreviewMontaje({ src: base, inicio: ini, fin, anims: previas, concepto: conceptoLinea });
                    try { localStorage.setItem('preview_anim', JSON.stringify({ inicio: ini, fin, concepto: conceptoLinea, anims: previas.map(a => ({ capturaId: a.id, en: a.en, dur: a.dur })) })); } catch (_) {}
                  } else {
                    setPreviewMontaje({ src: r.videoUrl, inicio: 0, fin: Number.POSITIVE_INFINITY });
                  }
                  setHoja('Montaje');
                }}
                disabled={exportando}
                style={{ background: '#16a34a', border: 'none', borderRadius: '12px', padding: '0.7rem 1.2rem', fontFamily: 'Inter, sans-serif', fontWeight: 800, fontSize: '0.85rem', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', cursor: exportando ? 'wait' : 'pointer', opacity: exportando ? 0.6 : 1 }}
              >
                {exportando ? `${progresoVideo}%` : <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#ffffff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/></svg>}
              </button>
              <button
                onClick={() => { guardarCaptura(); setCapturaSeleccionada(null); setCapturaGuardada(null); setFiguras([]); setImgDim(null); setFiguraSeleccionada(null); }}
                style={{ background: '#dc2626', border: 'none', borderRadius: '12px', padding: '0.7rem 1rem', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', marginTop: '1.75rem' }}
              >
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#ffffff" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
              </button>
              {figuraSeleccionada && (
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '0.3rem' }}>
                  {figuras.find(f => f.id === figuraSeleccionada)?.tipo === 'texto' && (
                    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '0.4rem' }}>
                      <input
                        value={figuras.find(f => f.id === figuraSeleccionada)?.texto || ''}
                        onChange={(e) => actualizarFigura(figuraSeleccionada, { texto: e.target.value })}
                        placeholder="Escribe el texto"
                        autoFocus
                        onClick={(e) => e.stopPropagation()}
                        style={{ width: '180px', background: '#0f172a', border: '1px solid #334155', borderRadius: '8px', padding: '0.5rem 0.6rem', fontFamily: 'Inter, sans-serif', fontSize: '0.8rem', color: '#e2e8f0', outline: 'none' }}
                      />
                      <div style={{ display: 'flex', gap: '0.4rem' }}>
                        <button
                          onClick={() => actualizarFigura(figuraSeleccionada, { negrita: !figuras.find(f => f.id === figuraSeleccionada)?.negrita })}
                          title="Negrita"
                          style={{ background: figuras.find(f => f.id === figuraSeleccionada)?.negrita ? '#0ea5e9' : '#334155', border: 'none', borderRadius: '8px', padding: '0.4rem 0.7rem', fontFamily: 'Inter, sans-serif', fontWeight: 800, fontSize: '0.8rem', color: '#ffffff', cursor: 'pointer' }}
                        >
                          B
                        </button>
                        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '0.1rem' }}>
                          <span style={{ fontFamily: 'Inter, sans-serif', fontWeight: 700, fontSize: '0.65rem', color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Tamaño</span>
                          <input
                            type="range"
                            min="2"
                            max="20"
                            value={Math.round((figuras.find(f => f.id === figuraSeleccionada)?.fontSize ?? 0.06) * 100)}
                            onChange={(e) => actualizarFigura(figuraSeleccionada, { fontSize: Number(e.target.value) / 100 })}
                            title="Tamaño de la fuente"
                            style={{ width: '110px', cursor: 'pointer' }}
                          />
                        </div>
                      </div>
                    </div>
                  )}
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: '0.3rem', background: '#1e293b', padding: '0.4rem', borderRadius: '12px', border: '1px solid #334155' }}>
                    {colores.map(c => (
                      <button
                        key={c}
                        onClick={() => actualizarFigura(figuraSeleccionada, { color: c })}
                        title={c}
                        style={{ width: '18px', height: '18px', background: c, borderRadius: '6px', border: figuras.find(f => f.id === figuraSeleccionada)?.color === c ? '2px solid #ffffff' : '2px solid transparent', cursor: 'pointer', padding: 0 }}
                      />
                    ))}
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '0.2rem', marginTop: '0.3rem' }}>
                    <span style={{ fontFamily: 'Inter, sans-serif', fontWeight: 700, fontSize: '0.7rem', color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                      Opacidad
                    </span>
                    <input
                      type="range"
                      min="0"
                      max="100"
                      value={figuraSeleccionada ? Math.round((figuras.find(f => f.id === figuraSeleccionada)?.opacidad ?? 0.5) * 100) : 50}
                      onChange={(e) => { if (figuraSeleccionada) actualizarFigura(figuraSeleccionada, { opacidad: Number(e.target.value) / 100 }); }}
                      disabled={!figuraSeleccionada}
                      title="Opacidad"
                      style={{ width: '120px', cursor: 'pointer' }}
                    />
                  </div>
                  {figuras.find(f => f.id === figuraSeleccionada)?.tipo === 'circulo' && (
                    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '0.2rem', marginTop: '0.3rem' }}>
                      <span style={{ fontFamily: 'Inter, sans-serif', fontWeight: 700, fontSize: '0.7rem', color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                        Rotar
                      </span>
                      <input
                        type="range"
                        min="0"
                        max="360"
                        value={Math.round(figuras.find(f => f.id === figuraSeleccionada)?.rot ?? 0)}
                        onChange={(e) => actualizarFigura(figuraSeleccionada, { rot: Number(e.target.value) })}
                        title="Rotación de la figura"
                        style={{ width: '120px', cursor: 'pointer' }}
                      />
                    </div>
                  )}
                  {[ 'linea', 'flecha', 'polilinea', 'circuito', 'c', 'circulo', 'cuadrado'].includes(figuras.find(f => f.id === figuraSeleccionada)?.tipo) ? (
                    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '0.2rem' }}>
                      <span style={{ fontFamily: 'Inter, sans-serif', fontWeight: 700, fontSize: '0.7rem', color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                        Grosor
                      </span>
                      <input
                        type="range"
                        min="1"
                        max="20"
                        value={Math.round((figuras.find(f => f.id === figuraSeleccionada)?.grosor ?? 0.005) * (imgDim?.h || 500))}
                        onChange={(e) => actualizarFigura(figuraSeleccionada, { grosor: Number(e.target.value) / (imgDim?.h || 500) })}
                        title="Grosor de la línea"
                        style={{ width: '120px', cursor: 'pointer' }}
                      />
                    </div>
                  ) : null}
                  {figuras.find(f => f.id === figuraSeleccionada)?.tipo === 'c' && (
                    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '0.2rem' }}>
                      <span style={{ fontFamily: 'Inter, sans-serif', fontWeight: 700, fontSize: '0.7rem', color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                        Rotar
                      </span>
                      <input
                        type="range"
                        min="0"
                        max="360"
                        value={Math.round(figuras.find(f => f.id === figuraSeleccionada)?.rot ?? 0)}
                        onChange={(e) => actualizarFigura(figuraSeleccionada, { rot: Number(e.target.value) })}
                        title="Rotación de la C"
                        style={{ width: '120px', cursor: 'pointer' }}
                      />
                    </div>
                  )}
                  {(figuras.find(f => f.id === figuraSeleccionada)?.tipo === 'flecha' || figuras.find(f => f.id === figuraSeleccionada)?.tipo === 'cuadrado' || figuras.find(f => f.id === figuraSeleccionada)?.tipo === 'circulo') && (
                    <button
                      onClick={() => actualizarFigura(figuraSeleccionada, { discontinuo: !figuras.find(f => f.id === figuraSeleccionada)?.discontinuo })}
                      title="Continuidad de la flecha"
                      style={{ background: figuras.find(f => f.id === figuraSeleccionada)?.discontinuo ? '#0ea5e9' : '#334155', border: 'none', borderRadius: '12px', padding: '0.4rem 0.8rem', fontFamily: 'Inter, sans-serif', fontWeight: 800, fontSize: '0.8rem', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', cursor: 'pointer' }}
                    >
                      {figuras.find(f => f.id === figuraSeleccionada)?.discontinuo ? 'Continua' : 'Discontinua'}
                    </button>
                  )}
                  {!['texto', 'linea', 'flecha', 'polilinea', 'circuito', 'cilindro'].includes(figuras.find(f => f.id === figuraSeleccionada)?.tipo) && (
                  <button
                    onClick={() => actualizarFigura(figuraSeleccionada, { rayado: !figuras.find(f => f.id === figuraSeleccionada)?.rayado })}
                    title="Rayas en diagonal"
                    style={{ background: figuras.find(f => f.id === figuraSeleccionada)?.rayado ? '#0ea5e9' : '#334155', border: 'none', borderRadius: '12px', padding: '0.4rem 0.8rem', fontFamily: 'Inter, sans-serif', fontWeight: 800, fontSize: '0.8rem', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', cursor: 'pointer', marginTop: '0.3rem' }}
                  >
                    Rayas
                  </button>
                  )}
                  <button
                    onClick={(e) => { e.stopPropagation(); if (figuraSeleccionada) borrarFiguraMenu(figuraSeleccionada); }}
                    style={{ background: '#dc2626', border: 'none', borderRadius: '12px', padding: '0.4rem 0.8rem', fontFamily: 'Inter, sans-serif', fontWeight: 800, fontSize: '0.8rem', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', cursor: 'pointer', marginTop: '0.3rem' }}
                  >
                    Borrar
                  </button>
                </div>
              )}
            </div>
          )}
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '0.75rem', padding: '1rem', borderRight: '1px solid #1e293b' }}>
            <button
              onClick={(e) => { e.stopPropagation(); setModoLineaClick(false); lineaOrigenRef.current = null; setModoFlechaClick(false); flechaOrigenRef.current = null; setModoCirculoClick(false); elipsesSessionRef.current = []; setFiguraClickPendiente(prev => prev === 'triangulo' ? null : 'triangulo'); }}
              title={figuraClickPendiente === 'triangulo' ? 'Cancelar triángulo' : 'Añadir triángulo con click'}
              style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: figuraClickPendiente === 'triangulo' ? '#16a34a' : '#0ea5e9', border: 'none', borderRadius: '12px', padding: '0.7rem', cursor: 'pointer' }}
            >
              <svg width="26" height="26" viewBox="0 0 24 24" fill="#ffffff" stroke="#ffffff" strokeWidth="1.5" strokeLinejoin="round">
                <polygon points="12,3 22,20 2,20" />
              </svg>
            </button>
            <button
               onClick={(e) => {
                 e.stopPropagation();
                 setModoLineaClick(false); lineaOrigenRef.current = null;
                 setModoFlechaClick(false); flechaOrigenRef.current = null;
                 setModoCirculoClick(false); elipsesSessionRef.current = [];
                 setFiguraClickPendiente(null);
                 if (modoCuadrado) { setModoCuadrado(false); setPuntosCuadrado([]); }
                 else { setModoCuadrado(true); setPuntosCuadrado([]); setFiguraSeleccionada(null); }
               }}
               title={modoCuadrado ? 'Cancelar cuadrado' : 'Añadir cuadrado con 4 clics'}
               style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: modoCuadrado ? '#16a34a' : '#0ea5e9', border: 'none', borderRadius: '12px', padding: '0.7rem', cursor: 'pointer' }}
            >
              <svg width="26" height="26" viewBox="0 0 24 24" fill="#ffffff" stroke="#ffffff" strokeWidth="1.5" strokeLinejoin="round">
                <rect x="5" y="5" width="14" height="14" />
              </svg>
            </button>
            <button
              onClick={(e) => { e.stopPropagation(); setModoLineaClick(false); lineaOrigenRef.current = null; setModoFlechaClick(false); flechaOrigenRef.current = null; setModoCirculoClick(false); elipsesSessionRef.current = []; setFiguraClickPendiente(prev => prev === 'circulo' ? null : 'circulo'); }}
              title={figuraClickPendiente === 'circulo' ? 'Cancelar círculo' : 'Añadir círculo con click'}
              style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: figuraClickPendiente === 'circulo' ? '#16a34a' : '#0ea5e9', border: 'none', borderRadius: '12px', padding: '0.7rem', cursor: 'pointer' }}
            >
              <svg width="26" height="26" viewBox="0 0 24 24" fill="#ffffff" stroke="#ffffff" strokeWidth="1.5">
                <circle cx="12" cy="12" r="9" />
              </svg>
            </button>
            <button
              onClick={(e) => { e.stopPropagation(); setModoLineaClick(false); lineaOrigenRef.current = null; setModoFlechaClick(false); flechaOrigenRef.current = null; setModoCirculoClick(false); elipsesSessionRef.current = []; setFiguraClickPendiente(prev => prev === 'cilindro' ? null : 'cilindro'); }}
              title={figuraClickPendiente === 'cilindro' ? 'Cancelar cilindro' : 'Añadir cilindro con click'}
              style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: figuraClickPendiente === 'cilindro' ? '#16a34a' : '#0ea5e9', border: 'none', borderRadius: '12px', padding: '0.7rem', cursor: 'pointer' }}
            >
              <svg width="26" height="26" viewBox="0 0 24 24" fill="#ffffff" stroke="#ffffff" strokeWidth="1.5">
                <ellipse cx="12" cy="6" rx="7" ry="3" />
                <rect x="5" y="6" width="14" height="12" />
                <ellipse cx="12" cy="18" rx="7" ry="3" />
              </svg>
            </button>
            <button
              onClick={(e) => { e.stopPropagation(); setModoLineaClick(false); lineaOrigenRef.current = null; setModoFlechaClick(false); flechaOrigenRef.current = null; setModoCirculoClick(false); elipsesSessionRef.current = []; setFiguraClickPendiente(prev => prev === 'c' ? null : 'c'); }}
              title={figuraClickPendiente === 'c' ? 'Cancelar C' : 'Añadir C con click'}
              style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: figuraClickPendiente === 'c' ? '#16a34a' : '#0ea5e9', border: 'none', borderRadius: '12px', padding: '0.7rem', cursor: 'pointer' }}
            >
              <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#ffffff" strokeWidth="2" strokeLinecap="round">
                <path d="M 18 5 A 9 9 0 1 0 18 19" />
              </svg>
            </button>
            <button
              onClick={(e) => { e.stopPropagation(); setModoLineaClick(false); lineaOrigenRef.current = null; setModoFlechaClick(false); flechaOrigenRef.current = null; setModoCirculoClick(false); elipsesSessionRef.current = []; setFiguraClickPendiente(prev => prev === 'texto' ? null : 'texto'); }}
              title={figuraClickPendiente === 'texto' ? 'Cancelar texto' : 'Añadir texto con click'}
              style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: figuraClickPendiente === 'texto' ? '#16a34a' : '#0ea5e9', border: 'none', borderRadius: '12px', padding: '0.7rem', cursor: 'pointer' }}
            >
              <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#ffffff" strokeWidth="1.5">
                <polyline points="4,7 4,4 20,4 20,7" />
                <line x1="9" y1="20" x2="15" y2="20" />
                <line x1="12" y1="4" x2="12" y2="20" />
              </svg>
            </button>
            <button
              onClick={(e) => {
                e.stopPropagation();
                if (modoCirculoClick) { setModoCirculoClick(false); elipsesSessionRef.current = []; }
                lineaOrigenRef.current = null;
                setFiguraClickPendiente(null);
                setModoLineaClick(prev => !prev);
              }}
              title={modoLineaClick ? 'Cancelar línea' : 'Añadir línea con clicks'}
              style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: modoLineaClick ? '#16a34a' : '#0ea5e9', border: 'none', borderRadius: '12px', padding: '0.7rem', cursor: 'pointer' }}
            >
              <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#ffffff" strokeWidth="2" strokeLinecap="round">
                <line x1="4" y1="20" x2="20" y2="4" />
              </svg>
            </button>
             <button
                onClick={(e) => {
                  e.stopPropagation();
                  if (modoCirculoClick) { setModoCirculoClick(false); elipsesSessionRef.current = []; }
                  flechaOrigenRef.current = null;
                  setFiguraClickPendiente(null);
                  setModoFlechaClick(prev => !prev);
                }}
                title={modoFlechaClick ? 'Cancelar flecha' : 'Añadir flecha con clicks'}
                style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: modoFlechaClick ? '#16a34a' : '#0ea5e9', border: 'none', borderRadius: '12px', padding: '0.7rem', cursor: 'pointer' }}
              >
                <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#ffffff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <line x1="4" y1="20" x2="19" y2="5" />
                  <polyline points="11,5 19,5 19,13" />
                </svg>
              </button>
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  if (modoCirculoClick) {
                    const pts = elipsesSessionRef.current;
                    if (pts.length >= 2) {
                      setFiguras(prev => {
                        const sessionCircles = prev.filter(f => f.tipo === 'circulo' && f.sinRelleno && pts.some(p => Math.abs(f.x - p.x) < 0.02 && Math.abs(f.y - p.y) < 0.02));
                        const sessionIds = sessionCircles.map(f => f.id);
                        const elipses = pts.map((p, i) => {
                          const original = sessionCircles[i] || {};
                          return { x: p.x, y: p.y, rx: (original.ancho || 0.04) / 2, ry: (original.alto || 0.025) / 2 };
                        });
                        const id = Date.now();
                        const circuito = { id, tipo: 'circuito', elipses, color: '#38bdf8', opacidad: 1, grosor: 0.003, crecimiento: 0 };
                        if (circuitoAnimRef.current) cancelAnimationFrame(circuitoAnimRef.current);
                        const t0 = performance.now();
                        const paso = (t) => {
                          const pp = Math.min(1, (t - t0) / 1000);
                          const e = 1 - Math.pow(1 - pp, 3);
                          setFiguras(curr => curr.map(f => f.id === id ? { ...f, crecimiento: e } : f));
                          if (pp < 1) circuitoAnimRef.current = requestAnimationFrame(paso);
                          else circuitoAnimRef.current = null;
                        };
                        circuitoAnimRef.current = requestAnimationFrame(paso);
                        return [...prev.filter(f => !sessionIds.includes(f.id)), circuito];
                      });
                    } else if (pts.length === 1) {
                      setFiguras(prev => prev.filter(f => !(f.tipo === 'circulo' && f.sinRelleno && pts.some(p => Math.abs(f.x - p.x) < 0.02 && Math.abs(f.y - p.y) < 0.02))));
                    }
                    elipsesSessionRef.current = [];
                    setAviso('');
                  } else {
                    elipsesSessionRef.current = [];
                    setAviso('');
                  }
                  setFiguraClickPendiente(null);
                  setModoCirculoClick(prev => !prev);
                }}
               title={modoCirculoClick ? 'Desactivar y unir elipses' : 'Colocar elipses con click'}
               style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: modoCirculoClick ? '#16a34a' : '#0ea5e9', border: 'none', borderRadius: '12px', padding: '0.7rem', cursor: 'pointer' }}
             >
              <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#ffffff" strokeWidth="2" strokeLinecap="round">
                <line x1="8" y1="12" x2="16" y2="12" />
                <circle cx="8" cy="12" r="4.5" />
                <circle cx="16" cy="12" r="4.5" />
              </svg>
            </button>
          </div>
          <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }} onClick={(e) => {
            if (figuraCopiada) {
              const p = puntoImagen(e);
              if (p) {
                const x = Math.min(1, Math.max(0, p.x));
                const y = Math.min(1, Math.max(0, p.y));
                const clon = clonarFiguraEn(figuraCopiada, x, y);
                setFiguras(prev => [...prev, clon]);
                setFiguraSeleccionada(clon.id);
              }
              setFiguraCopiada(null);
              setAviso(null);
              return;
            }
            if (figuraClickPendiente) {
              const p = puntoImagen(e);
              if (p) {
                const x = Math.min(1, Math.max(0, p.x));
                const y = Math.min(1, Math.max(0, p.y));
                if (figuraClickPendiente === 'triangulo') {
                  const id = Date.now();
                  setFiguras(prev => [...prev, { id, tipo: 'triangulo', x, y, ancho: 0.06, alto: 0.35, color: '#f97316', opacidad: 0.7, crecimiento: 0.6 }]);
                  setFiguraSeleccionada(id);
                  if (triAnimRef.current) cancelAnimationFrame(triAnimRef.current);
                  triAnimIdRef.current = id;
                  triAnimElapsedRef.current = 0;
                  triAnimStartRef.current = performance.now();
                  const paso = (t) => {
                    const v = videoRef.current;
                    if (v && !v.paused) triAnimElapsedRef.current += (t - triAnimStartRef.current);
                    triAnimStartRef.current = t;
                    const pp = Math.min(1, triAnimElapsedRef.current / 4000);
                    const e2 = 0.6 + 0.4 * (1 - Math.pow(1 - pp, 2.5));
                    setFiguras(prev => prev.map(f => f.id === id ? { ...f, crecimiento: e2 } : f));
                    if (pp < 1) triAnimRef.current = requestAnimationFrame(paso);
                    else triAnimRef.current = null;
                  };
                  triAnimRef.current = requestAnimationFrame(paso);
                } else if (figuraClickPendiente === 'circulo') {
                  const id = Date.now();
                  setFiguras(prev => [...prev, { id, tipo: 'circulo', x, y, ancho: 0.2, alto: 0.2, color: '#38bdf8', opacidad: 0.5, crecimiento: 0, rot: 0, grosor: 0.005 }]);
                  setFiguraSeleccionada(id);
                } else if (figuraClickPendiente === 'cilindro') {
                  const id = Date.now();
                  setFiguras(prev => [...prev, { id, tipo: 'cilindro', x, y, ancho: 0.12, alto: 0.2, color: '#38bdf8', opacidad: 0.7, crecimiento: 1, rot: 0, grosor: 0.005, discontinuo: false }]);
                  setFiguraSeleccionada(id);
                } else if (figuraClickPendiente === 'c') {
                  const id = Date.now();
                  setFiguras(prev => [...prev, { id, tipo: 'c', x, y, ancho: 0.06, alto: 0.06, color: '#38bdf8', opacidad: 1, grosor: 0.005, rot: 0, hueco: 90, crecimiento: 1 }]);
                  setFiguraSeleccionada(id);
                } else if (figuraClickPendiente === 'texto') {
                  const id = Date.now();
                  setFiguras(prev => [...prev, { id, tipo: 'texto', x, y, fontSize: 0.06, color: '#ffffff', opacidad: 1, texto: 'Texto', negrita: false }]);
                  setFiguraSeleccionada(id);
                }
              }
              setFiguraClickPendiente(null);
              return;
            }
            if (modoFlechaClick) {
              const p = puntoImagen(e);
              if (p) {
                if (!flechaOrigenRef.current) {
                  flechaOrigenRef.current = { x: Math.min(1, Math.max(0, p.x)), y: Math.min(1, Math.max(0, p.y)) };
                } else {
                  const x1 = flechaOrigenRef.current.x;
                  const y1 = flechaOrigenRef.current.y;
                  const x2 = Math.min(1, Math.max(0, p.x));
                  const y2 = Math.min(1, Math.max(0, p.y));
                  const cx = (x1 + x2) / 2;
                  const cy = (y1 + y2) / 2;
                  const id = Date.now();
                  setFiguras(prev => [...prev, { id, tipo: 'flecha', x1, y1, x2, y2, cx, cy, color: '#38bdf8', opacidad: 1, grosor: 0.005, discontinuo: false, cabeza: 1, crecimiento: 0 }]);
                  setFiguraSeleccionada(id);
                  flechaOrigenRef.current = null;
                  setModoFlechaClick(false);
                  if (flechaAnimRef.current) cancelAnimationFrame(flechaAnimRef.current);
                  const t0 = performance.now();
                  const paso = (t) => {
                    const pp = Math.min(1, (t - t0) / 1000);
                    const e = 1 - Math.pow(1 - pp, 3);
                    setFiguras(prev => prev.map(f => f.id === id ? { ...f, crecimiento: e } : f));
                    if (pp < 1) flechaAnimRef.current = requestAnimationFrame(paso);
                    else flechaAnimRef.current = null;
                  };
                  flechaAnimRef.current = requestAnimationFrame(paso);
                }
              }
              return;
            }
            if (modoLineaClick) {
              const p = puntoImagen(e);
              if (p) {
                if (!lineaOrigenRef.current) {
                  lineaOrigenRef.current = { x: Math.min(1, Math.max(0, p.x)), y: Math.min(1, Math.max(0, p.y)) };
                } else {
                  const x1 = lineaOrigenRef.current.x;
                  const y1 = lineaOrigenRef.current.y;
                  const x2 = Math.min(1, Math.max(0, p.x));
                  const y2 = Math.min(1, Math.max(0, p.y));
                  const id = Date.now();
                  setFiguras(prev => [...prev, { id, tipo: 'linea', x1, y1, x2: x1, y2: y1, color: '#38bdf8', opacidad: 1, grosor: 0.005 }]);
                  setFiguras(prev => prev.map(f => f.id === id ? { ...f, x2, y2 } : f));
                  setFiguraSeleccionada(id);
                  lineaOrigenRef.current = null;
                  setModoLineaClick(false);
                }
              }
              return;
            }
            if (modoCirculoClick) {
              const p = puntoImagen(e);
              if (p) {
                const id = Date.now();
                setFiguras(prev => [...prev, { id, tipo: 'circulo', x: Math.min(1, Math.max(0, p.x)), y: Math.min(1, Math.max(0, p.y)), ancho: 0.04, alto: 0.025, color: '#38bdf8', opacidad: 0, crecimiento: 1, sinRelleno: true, rot: 0 }]);
                setFiguraSeleccionada(id);
                elipsesSessionRef.current.push({ x: Math.min(1, Math.max(0, p.x)), y: Math.min(1, Math.max(0, p.y)) });
              }
              return;
            }
            if (modoCuadrado) {
              const p = puntoImagen(e);
              if (p) {
                const pt = { x: Math.min(1, Math.max(0, p.x)), y: Math.min(1, Math.max(0, p.y)) };
                setPuntosCuadrado(prev => {
                  const next = [...prev, pt];
                  if (next.length >= 4) {
                    const id = Date.now();
                    setFiguras(curr => [...curr, { id, tipo: 'cuadrado', puntos: next.slice(0,4), color: '#f97316', opacidad: 0.7, crecimiento: 0, grosor: 0.005 }]);
                    setFiguraSeleccionada(id);
                    setModoCuadrado(false);
                    const t0 = performance.now();
                    const pasoCuad = (t) => {
                      const pp = Math.min(1, (t - t0) / 50);
                      setFiguras(curr => curr.map(f => f.id === id ? { ...f, crecimiento: pp } : f));
                      if (pp < 1) requestAnimationFrame(pasoCuad);
                    };
                    requestAnimationFrame(pasoCuad);
                    return [];
                  }
                  return next;
                });
              }
            } else if (modoPolilinea) {
              const p = puntoImagen(e);
              if (p) setPuntosPolilinea(prev => [...prev, { x: Math.min(1, Math.max(0, p.x)), y: Math.min(1, Math.max(0, p.y)) }]);
            } else {
              setFiguraSeleccionada(null);
            }
          }}>
            {capturaSeleccionada ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: '1.5rem', ...(fotoCompleta ? { width: '100%', height: '100%', justifyContent: 'center', alignItems: 'center' } : {}) }}>
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '0.75rem', ...(fotoCompleta ? { width: '100%', height: '100%' } : {}) }}>
                  <div style={{ position: 'relative', display: 'inline-block', ...(fotoCompleta ? { width: '100%', height: '100%' } : {}) }} onClick={() => setFiguraSeleccionada(null)}>
                  <img
                    src={capturaSeleccionada.baseDataUrl || capturaSeleccionada.dataUrl}
                    alt="Captura en edición"
                    onLoad={(e) => setImgDim({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
                    style={{ display: 'block', pointerEvents: 'none', ...(fotoCompleta ? { width: '100%', height: '100%', maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' } : { maxWidth: '100%', maxHeight: '80vh' }), borderRadius: '12px', border: '1px solid #334155' }}
                  />
                  {imgDim && (
                    <svg
                      ref={svgRef}
                      viewBox={`0 0 ${imgDim.w} ${imgDim.h}`}
                      onPointerMove={(e) => {
                        const d = dragRef.current;
                        if (!d) return;
                        const p = puntoImagen(e);
                        if (!p) return;
                        if (d.tipo === 'mover') {
                          if (d.tipoFig === 'polilinea' || (d.tipoFig === 'cuadrado' && Array.isArray(d.puntos))) {
                            const dx = p.x - d.px;
                            const dy = p.y - d.py;
                            actualizarFigura(d.id, { puntos: (d.puntos || []).map(pt => ({ x: pt.x + dx, y: pt.y + dy })) });
                          } else if (d.tipoFig === 'linea' || d.tipoFig === 'flecha') {
                            const dx = p.x - d.px;
                            const dy = p.y - d.py;
                            const up = { x1: d.x1 + dx, y1: d.y1 + dy, x2: d.x2 + dx, y2: d.y2 + dy };
                            if (d.cx != null) { up.cx = d.cx + dx; up.cy = d.cy + dy; }
                            actualizarFigura(d.id, up);
                          } else if (d.tipoFig === 'circuito') {
                            const dx = p.x - d.px;
                            const dy = p.y - d.py;
                            const elipses = (d.elipses || []).map(el => ({ ...el, x: el.x + dx, y: el.y + dy }));
                            actualizarFigura(d.id, { elipses });
                          } else {
                            actualizarFigura(d.id, { x: d.ox + (p.x - d.px), y: d.oy + (p.y - d.py) });
                          }
                        } else if (d.tipo === 'polilineaPunto') {
                          actualizarFigura(d.id, { puntos: (d.puntos || []).map((pt, i) => i === d.indice ? { x: p.x, y: p.y } : pt) });
                        } else if (d.tipo === 'circuitoPunto') {
                          const elipses = (figuras.find(f => f.id === d.id)?.elipses || []).map((el, i) => i === d.indice ? { ...el, x: p.x, y: p.y } : el);
                          actualizarFigura(d.id, { elipses });
                        } else if (d.tipo === 'circuitoRadioX') {
                          const elipses = (figuras.find(f => f.id === d.id)?.elipses || []).map((el, i) => i === d.indice ? { ...el, rx: Math.max(0.01, Math.abs(p.x - el.x)) } : el);
                          actualizarFigura(d.id, { elipses });
                        } else if (d.tipo === 'circuitoRadioY') {
                          const elipses = (figuras.find(f => f.id === d.id)?.elipses || []).map((el, i) => i === d.indice ? { ...el, ry: Math.max(0.01, Math.abs(p.y - el.y)) } : el);
                          actualizarFigura(d.id, { elipses });
                        } else if (d.tipo === 'circuitoRot') {
                          const elipses = (figuras.find(f => f.id === d.id)?.elipses || []).map((el, i) => {
                            if (i !== d.indice) return el;
                            const ang = Math.atan2((p.y - el.y) * imgDim.h, (p.x - el.x) * imgDim.w) * 180 / Math.PI;
                            return { ...el, rot: ((ang - (el.hueco ?? 110) / 2) % 360 + 360) % 360 };
                          });
                          actualizarFigura(d.id, { elipses });
                        } else if (d.tipo === 'circuloRot') {
                          const figCir = figuras.find(ff => ff.id === d.id);
                          if (figCir) {
                            const angCir = Math.atan2((p.y - figCir.y) * imgDim.h, (p.x - figCir.x) * imgDim.w) * 180 / Math.PI;
                            actualizarFigura(d.id, { rot: ((angCir + 90) % 360 + 360) % 360 });
                          }
                        } else if (d.tipo === 'circuitoHueco') {
                          const elipses = (figuras.find(f => f.id === d.id)?.elipses || []).map((el, i) => {
                            if (i !== d.indice) return el;
                            const ang = (Math.atan2((p.y - el.y) * imgDim.h, (p.x - el.x) * imgDim.w) * 180 / Math.PI + 360) % 360;
                            let dif = ((ang - (el.rot ?? 270)) % 360 + 360) % 360;
                            if (dif > 180) dif -= 360;
                            return { ...el, hueco: Math.max(8, Math.min(340, Math.abs(dif) * 2)) };
                          });
                          actualizarFigura(d.id, { elipses });
                        } else if (d.tipo === 'circuitoTramoA' || d.tipo === 'circuitoTramoB') {
                          const fig = figuras.find(f => f.id === d.id);
                          const a = fig?.elipses?.[d.indice];
                          const b = fig?.elipses?.[d.indice + 1];
                          if (fig && a && b) {
                            const ref = d.tipo === 'circuitoTramoA' ? a : b;
                            const ang = (Math.atan2((p.y - ref.y) * imgDim.h, (p.x - ref.x) * imgDim.w) * 180 / Math.PI + 360) % 360;
                            const tramos = [...(fig.tramos || [])];
                            while (tramos.length < fig.elipses.length - 1) tramos.push({});
                            tramos[d.indice] = { ...(tramos[d.indice] || {}), [d.tipo === 'circuitoTramoA' ? 'angA' : 'angB']: ang };
                            actualizarFigura(d.id, { tramos });
                          }
                        } else if (d.tipo === 'lineaPunto') {
                          if (d.cual === 'p1') {
                            actualizarFigura(d.id, { x1: p.x, y1: p.y, cx: d.cx + (p.x - d.px), cy: d.cy + (p.y - d.py) });
                          } else {
                            actualizarFigura(d.id, { x2: p.x, y2: p.y, cx: d.cx + (p.x - d.px), cy: d.cy + (p.y - d.py) });
                          }
                        } else if (d.tipo === 'flechaCurva') {
                          actualizarFigura(d.id, { cx: p.x, cy: p.y });
                        } else if (d.tipo === 'resize') {
                          if (d.tipoFig === 'texto') {
                            actualizarFigura(d.id, { fontSize: Math.max(0.01, d.tamInicial + (p.y - d.py) * 2) });
                          } else {
                            actualizarFigura(d.id, { ancho: Math.max(0.02, Math.abs(p.x - d.fx) * 2), alto: Math.max(0.02, Math.abs(p.y - d.fy) * 2) });
                          }
                        }
                      }}
                      onPointerUp={() => { dragRef.current = null; }}
                      onPointerCancel={() => { dragRef.current = null; }}
                      style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }}
                    >
                      <defs>
                        {figuras.filter(f => f.rayado).map(f => (
                          <pattern key={f.id} id={`rayado-${f.id}`} patternUnits="userSpaceOnUse" width="7" height="7" patternTransform="rotate(45)">
                            <line x1="0" y1="0" x2="0" y2="7" stroke={f.color} strokeWidth="4" />
                          </pattern>
                        ))}
                      </defs>
                      {figuras.map(f => {
                        const x = f.x * imgDim.w;
                        const y = f.y * imgDim.h;
                        const ancho = f.ancho * imgDim.w;
                        const alto = f.alto * imgDim.h;
                        const sel = figuraSeleccionada === f.id;
                        const shapeProps = {
                          fill: f.sinRelleno ? 'none' : (f.rayado ? `url(#rayado-${f.id})` : f.color),
                          fillOpacity: f.sinRelleno ? 0 : (f.opacidad ?? 0.5),
                          stroke: f.color,
                          strokeWidth: sel ? 3 : 2,
                          strokeDasharray: f.discontinuo ? '6,4' : undefined,
                          style: { pointerEvents: 'all', cursor: 'move' },
                          onClick: (e) => { e.stopPropagation(); setFiguraSeleccionada(f.id); },
                          onPointerDown: (e) => {
                            if (e.button !== 0) return;
                            if (circuloAnimRef.current) { cancelAnimationFrame(circuloAnimRef.current); circuloAnimRef.current = null; }
                            if (lineaAnimRef.current) { cancelAnimationFrame(lineaAnimRef.current); lineaAnimRef.current = null; }
                            if (flechaAnimRef.current) { cancelAnimationFrame(flechaAnimRef.current); flechaAnimRef.current = null; if (f.tipo === 'flecha') actualizarFigura(f.id, { cabeza: 1 }); }
                            if (triAnimRef.current) { cancelAnimationFrame(triAnimRef.current); triAnimRef.current = null; if (f.tipo === 'triangulo') actualizarFigura(f.id, { crecimiento: 1 }); }
                            if (circuitoAnimRef.current) { cancelAnimationFrame(circuitoAnimRef.current); circuitoAnimRef.current = null; }
                            setFiguraSeleccionada(f.id);
                            const p = puntoImagen(e);
                            if (!p) return;
                            dragRef.current = { tipo: 'mover', id: f.id, ox: f.x, oy: f.y, px: p.x, py: p.y, tipoFig: f.tipo, x1: f.x1, y1: f.y1, x2: f.x2, y2: f.y2, cx: f.cx, cy: f.cy, puntos: f.puntos, elipses: f.elipses };
                            e.currentTarget.setPointerCapture(e.pointerId);
                          },
                        };
 const shape = f.tipo === 'triangulo'
                          ? (() => {
                              const eTri = f.crecimiento ?? 1;
                              const apexYTri = y - alto / 2;
                              const hhTri = alto * eTri;
                              const hwTri = (ancho / 2) * eTri;
                              const baseYTri = apexYTri + hhTri;
                              const dTri = pathTrianguloRedondeado({ x, y: apexYTri }, { x: x - hwTri, y: baseYTri }, { x: x + hwTri, y: baseYTri }, Math.min(ancho, alto) * 0.12 * eTri);
                              return <path {...shapeProps} d={dTri} />;
                            })()
                           : f.tipo === 'cuadrado'
                              ? (Array.isArray(f.puntos)
                                  ? (() => {
                                      const e = f.crecimiento ?? 1;
                                      const cx = f.puntos.reduce((s,p)=>s+p.x,0)/f.puntos.length;
                                      const cy = f.puntos.reduce((s,p)=>s+p.y,0)/f.puntos.length;
                                      const pts = f.puntos.map(p => (cx + (p.x-cx)*e)*imgDim.w + ',' + (cy + (p.y-cy)*e)*imgDim.h).join(' ');
                                      return <polygon {...shapeProps} points={pts} strokeWidth={Math.max(1, (f.grosor ?? 0.005) * imgDim.h)} />;
                                    })()
                                  : <rect {...shapeProps} x={x - ancho / 2} y={y - alto / 2} width={ancho} height={alto} transform={f.rot ? `rotate(${f.rot} ${x} ${y})` : undefined} strokeWidth={Math.max(1, (f.grosor ?? 0.005) * imgDim.h)} />)
                            : f.tipo === 'circulo'
                              ? <ellipse {...shapeProps} cx={x} cy={y} rx={ancho / 2} ry={alto / 2} transform={f.rot ? `rotate(${f.rot} ${x} ${y})` : undefined} stroke={f.sinRelleno ? '#ffffff' : f.color} strokeWidth={f.sinRelleno ? 1 : Math.max(1, (f.grosor ?? 0.005) * imgDim.h)} strokeDasharray={f.sinRelleno ? undefined : (f.discontinuo ? '6,4' : undefined)} />
                           : f.tipo === 'cilindro'
                              ? (() => {
                                  const w = ancho;
                                  const e = f.crecimiento ?? 1;
                                  const fullH = alto;
                                  const h = fullH * e;
                                  const r = Math.max(2, w * 0.18);
                                  const topY = y - fullH / 2;
                                  const botY = topY + h;
                                  const left = x - w / 2;
                                  const sw = Math.max(1, (f.grosor ?? 0.005) * imgDim.h);
                                  const dash = f.discontinuo ? '6,4' : undefined;
                                  const fill = f.sinRelleno ? 'none' : (f.rayado ? `url(#rayado-${f.id})` : f.color);
                                  const fillOp = f.sinRelleno ? 0 : (f.opacidad ?? 0.5);
                                  return (
                                    <g style={{ pointerEvents: 'all', cursor: 'move' }} onClick={shapeProps.onClick} onPointerDown={shapeProps.onPointerDown}>
                                      {e >= 0.99 && <ellipse cx={x} cy={botY} rx={w / 2} ry={r} fill={fill} fillOpacity={Math.min(1, fillOp + 0.25)} stroke="none" />}
                                      <rect x={left} y={topY} width={w} height={h} fill={fill} fillOpacity={fillOp} stroke="none" />
                                    </g>
                                  );
                                })()
                            : f.tipo === 'c'
                             ? (() => {
                                 const eC = f.crecimiento ?? 1;
                                 const exC = x;
                                 const eyC = y;
                                 const erxC = (ancho / 2) * eC;
                                 const eryC = (alto / 2) * eC;
                                 const huecoC = f.hueco ?? 90;
                                 const rotC = f.rot ?? 0;
                                 const a1C = (rotC + huecoC / 2) * Math.PI / 180;
                                 const a2C = a1C + (360 - huecoC) * Math.PI / 180;
                                 const x1C = exC + Math.cos(a1C) * erxC;
                                 const y1C = eyC + Math.sin(a1C) * eryC;
                                 const x2C = exC + Math.cos(a2C) * erxC;
                                 const y2C = eyC + Math.sin(a2C) * eryC;
                                 const largeC = (360 - huecoC) > 180 ? 1 : 0;
                                 const swC = (f.grosor ?? 0.005) * imgDim.h;
                                 const dC = `M ${x1C} ${y1C} A ${erxC} ${eryC} 0 ${largeC} 1 ${x2C} ${y2C}`;
                                 return <path {...shapeProps} d={dC} fill="none" stroke={f.color} strokeOpacity={f.opacidad ?? 1} strokeWidth={swC} strokeLinecap="round" />;
                               })()
                            : f.tipo === 'linea'
                              ? <line
                                  x1={f.x1 * imgDim.w}
                                  y1={f.y1 * imgDim.h}
                                  x2={f.x2 * imgDim.w}
                                  y2={f.y2 * imgDim.h}
                                  stroke={f.color}
                                  strokeOpacity={f.opacidad ?? 1}
                                  strokeWidth={(f.grosor || 0.005) * imgDim.h}
                                  strokeLinecap="round"
                                  style={{ pointerEvents: 'all', cursor: 'move' }}
                                  onClick={shapeProps.onClick}
                                  onPointerDown={shapeProps.onPointerDown}
                                />
                              : f.tipo === 'flecha'
                                ? (() => {
                                    const px1 = f.x1 * imgDim.w;
                                    const py1 = f.y1 * imgDim.h;
                                    const px2 = f.x2 * imgDim.w;
                                    const py2 = f.y2 * imgDim.h;
                                    const pcx = f.cx * imgDim.w;
                                    const pcy = f.cy * imgDim.h;
                                    const grosorPx = (f.grosor || 0.005) * imgDim.h;
                                    const ang = Math.atan2(py2 - pcy, px2 - pcx);
                                    const L = grosorPx * 6 * (f.cabeza ?? 1);
                                    const a = Math.PI / 6;
                                    const hx1 = px2 - L * Math.cos(ang - a);
                                    const hy1 = py2 - L * Math.sin(ang - a);
                                    const hx2 = px2 - L * Math.cos(ang + a);
                                    const hy2 = py2 - L * Math.sin(ang + a);
                                    return (
                                      <g style={{ pointerEvents: 'all', cursor: 'move' }} onClick={shapeProps.onClick} onPointerDown={shapeProps.onPointerDown}>
                                        <path
                                          d={`M ${px1} ${py1} Q ${pcx} ${pcy} ${px2} ${py2}`}
                                          fill="none"
                                          stroke={f.color}
                                          strokeOpacity={f.opacidad ?? 1}
                                          strokeWidth={grosorPx}
                                          strokeLinecap="round"
                                          strokeDasharray={f.discontinuo ? `${grosorPx * 3}, ${grosorPx * 2}` : undefined}
                                        />
                                        <polygon points={`${px2},${py2} ${hx1},${hy1} ${hx2},${hy2}`} fill={f.color} fillOpacity={f.opacidad ?? 1} />
                                      </g>
                                    );
                                  })()
: f.tipo === 'circuito'
                                ? (() => {
                                    const elipses = f.elipses || [{x:f.x1??0.2,y:f.y1??0.5,rx:f.rx1??0.08,ry:f.ry1??0.08},{x:f.x2??0.8,y:f.y2??0.5,rx:f.rx2??0.08,ry:f.ry2??0.08}];
                                    const grosorPx = (f.grosor || 0.005) * imgDim.h;
                                    return (
                                      <g style={{ pointerEvents: 'all', cursor: 'move' }} onClick={shapeProps.onClick} onPointerDown={shapeProps.onPointerDown}>
                                        {elipses.map((el, i) => {
                                          if (i === 0) return null;
                                          const a = elipses[i - 1], b = el;
                                          const tramo = (f.tramos || [])[i - 1] || {};
                                          const pa = tramo.angA != null ? puntoEnElipse(a, imgDim, tramo.angA) : interseccionLineaElipse(a, b, imgDim);
                                          const pb = tramo.angB != null ? puntoEnElipse(b, imgDim, tramo.angB) : interseccionLineaElipse(b, a, imgDim);
                                          if (!pa || !pb) return null;
                                          return <line key={`l${i}`} x1={pa.x} y1={pa.y} x2={pb.x} y2={pb.y} stroke={f.color} strokeOpacity={f.opacidad ?? 1} strokeWidth={grosorPx} strokeLinecap="round" />;
                                        })}
                                        {elipses.map((el, i) => {
                                          const erx = (el.rx ?? 0.08) * imgDim.w;
                                          const ery = (el.ry ?? 0.08) * imgDim.h;
                                          if (erx <= 0 || ery <= 0) return null;
                                          const rot = el.rot ?? 270;
                                          const hueco = el.hueco ?? 110;
                                          const a1 = (rot + hueco / 2) * Math.PI / 180;
                                          const a2 = a1 + (360 - hueco) * Math.PI / 180;
                                          const ax = el.x * imgDim.w + Math.cos(a1) * erx;
                                          const ay = el.y * imgDim.h + Math.sin(a1) * ery;
                                          const bx = el.x * imgDim.w + Math.cos(a2) * erx;
                                          const by = el.y * imgDim.h + Math.sin(a2) * ery;
                                          return <path key={i} d={`M ${ax} ${ay} A ${erx} ${ery} 0 ${360 - hueco > 180 ? 1 : 0} 1 ${bx} ${by}`} fill="none" stroke={f.color} strokeOpacity={f.opacidad ?? 1} strokeWidth={grosorPx} strokeLinecap="round" />;
                                        })}
                                      </g>
                                    );
                                  })()
                              : f.tipo === 'polilinea'
                                ? (() => {
                                    const pts = f.puntos || [];
                                    const grosorPx = (f.grosor || 0.006) * imgDim.h;
                                    const radio = Math.max(5, grosorPx * 1.2);
                                    return (
                                      <g style={{ pointerEvents: 'all', cursor: 'move' }} onClick={shapeProps.onClick} onPointerDown={shapeProps.onPointerDown}>
                                        {pts.length > 1 && (
                                          <polyline
                                            points={pts.map(p => `${p.x * imgDim.w},${p.y * imgDim.h}`).join(' ')}
                                            fill="none"
                                            stroke={f.color}
                                            strokeOpacity={f.opacidad ?? 1}
                                            strokeWidth={grosorPx}
                                            strokeLinecap="round"
                                            strokeLinejoin="round"
                                          />
                                        )}
                                        {pts.map((p, i) => (
                                          <circle key={i} cx={p.x * imgDim.w} cy={p.y * imgDim.h} r={radio} fill={f.color} fillOpacity={f.opacidad ?? 1} stroke="#ffffff" strokeWidth={sel ? 2 : 1} />
                                        ))}
                                      </g>
                                    );
                                  })()
                                : <text
                                  x={x}
                                  y={y}
                                  fontSize={(f.fontSize || 0.06) * imgDim.h}
                                  fill={f.color}
                                  fillOpacity={f.opacidad ?? 1}
                                  stroke={sel ? '#0ea5e9' : 'none'}
                                  strokeWidth={sel ? 1 : 0}
                                  textAnchor="middle"
                                  dominantBaseline="central"
                                  fontWeight={f.negrita ? 800 : 400}
                                  style={{ pointerEvents: 'all', cursor: 'move', userSelect: 'none' }}
                                  onClick={shapeProps.onClick}
                                  onPointerDown={shapeProps.onPointerDown}
                                >
                                  {f.texto || ''}
                                </text>;
                        const tamTxt = (f.fontSize || 0.06) * imgDim.h;
                        const anchoTxt = Math.max(60, (f.texto || 'Texto').length * tamTxt * 0.6);
                        return (
                          <g key={f.id} onClick={(e) => { e.stopPropagation(); setFiguraSeleccionada(f.id); }} onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); setFiguraSeleccionada(f.id); setMenuFigura({ id: f.id, x: e.clientX, y: e.clientY }); }}>
                            {shape}
                            {sel && (f.tipo === 'linea' || f.tipo === 'flecha' ? (
                              <>
                                <circle
                                  cx={f.x1 * imgDim.w}
                                  cy={f.y1 * imgDim.h}
                                  r={8}
                                  fill="#ffffff"
                                  stroke="#0ea5e9"
                                  strokeWidth="2"
                                  style={{ pointerEvents: 'all', cursor: 'nwse-resize' }}
                                  onClick={(e) => e.stopPropagation()}
                                  onPointerDown={(e) => {
                                    setFiguraSeleccionada(f.id);
                                    if (lineaAnimRef.current) { cancelAnimationFrame(lineaAnimRef.current); lineaAnimRef.current = null; }
                                    if (flechaAnimRef.current) { cancelAnimationFrame(flechaAnimRef.current); flechaAnimRef.current = null; actualizarFigura(f.id, { cabeza: 1 }); }
                                    const p = puntoImagen(e);
                                    if (!p) return;
                                    dragRef.current = { tipo: 'lineaPunto', id: f.id, cual: 'p1', cx: f.cx, cy: f.cy, px: p.x, py: p.y };
                                    e.currentTarget.setPointerCapture(e.pointerId);
                                  }}
                                />
                                <circle
                                  cx={f.x2 * imgDim.w}
                                  cy={f.y2 * imgDim.h}
                                  r={8}
                                  fill="#ffffff"
                                  stroke="#0ea5e9"
                                  strokeWidth="2"
                                  style={{ pointerEvents: 'all', cursor: 'nwse-resize' }}
                                  onClick={(e) => e.stopPropagation()}
                                  onPointerDown={(e) => {
                                    setFiguraSeleccionada(f.id);
                                    if (lineaAnimRef.current) { cancelAnimationFrame(lineaAnimRef.current); lineaAnimRef.current = null; }
                                    if (flechaAnimRef.current) { cancelAnimationFrame(flechaAnimRef.current); flechaAnimRef.current = null; actualizarFigura(f.id, { cabeza: 1 }); }
                                    const p = puntoImagen(e);
                                    if (!p) return;
                                    dragRef.current = { tipo: 'lineaPunto', id: f.id, cual: 'p2', cx: f.cx, cy: f.cy, px: p.x, py: p.y };
                                    e.currentTarget.setPointerCapture(e.pointerId);
                                  }}
                                />
                                {f.tipo === 'flecha' && (
                                  <circle
                                    cx={f.cx * imgDim.w}
                                    cy={f.cy * imgDim.h}
                                    r={8}
                                    fill="#facc15"
                                    stroke="#0ea5e9"
                                    strokeWidth="2"
                                    style={{ pointerEvents: 'all', cursor: 'grab' }}
                                    title="Arrastra para curvar la flecha"
                                    onClick={(e) => e.stopPropagation()}
                                    onPointerDown={(e) => {
                                      setFiguraSeleccionada(f.id);
                                      if (flechaAnimRef.current) { cancelAnimationFrame(flechaAnimRef.current); flechaAnimRef.current = null; actualizarFigura(f.id, { cabeza: 1 }); }
                                      const p = puntoImagen(e);
                                      if (!p) return;
                                      dragRef.current = { tipo: 'flechaCurva', id: f.id };
                                      e.currentTarget.setPointerCapture(e.pointerId);
                                    }}
                                  />
                                )}
                              </>
                            ) : (f.tipo === 'polilinea' || (f.tipo === 'cuadrado' && Array.isArray(f.puntos))) ? (
                              <>
                                {(f.puntos || []).map((p, i) => (
                                  <circle
                                    key={i}
                                    cx={p.x * imgDim.w}
                                    cy={p.y * imgDim.h}
                                    r={8}
                                    fill="#ffffff"
                                    stroke="#0ea5e9"
                                    strokeWidth="2"
                                    style={{ pointerEvents: 'all', cursor: 'nwse-resize' }}
                                    onClick={(e) => e.stopPropagation()}
                                    onPointerDown={(e) => {
                                      setFiguraSeleccionada(f.id);
                                      const pp = puntoImagen(e);
                                      if (!pp) return;
                                      dragRef.current = { tipo: 'polilineaPunto', id: f.id, indice: i, puntos: f.puntos };
                                      e.currentTarget.setPointerCapture(e.pointerId);
                                    }}
                                  />
                                ))}
                              </>
                            ) : f.tipo === 'circuito' ? (
                              <>
                                {(f.elipses || []).map((el, i) => (
                                  <g key={i}>
                                    <circle
                                      cx={el.x * imgDim.w}
                                      cy={el.y * imgDim.h}
                                      r={7}
                                      fill="#ffffff"
                                      stroke="#0ea5e9"
                                      strokeWidth="2"
                                      style={{ pointerEvents: 'all', cursor: 'move' }}
                                      title={`Mover aro ${i + 1}`}
                                      onClick={(e) => e.stopPropagation()}
                                      onPointerDown={(e) => {
                                        setFiguraSeleccionada(f.id);
                                        if (circuitoAnimRef.current) { cancelAnimationFrame(circuitoAnimRef.current); circuitoAnimRef.current = null; }
                                        const p = puntoImagen(e);
                                        if (!p) return;
                                        dragRef.current = { tipo: 'circuitoPunto', id: f.id, indice: i };
                                        e.currentTarget.setPointerCapture(e.pointerId);
                                      }}
                                    />
                                    <circle
                                      cx={(el.x + (el.rx ?? 0.08)) * imgDim.w}
                                      cy={el.y * imgDim.h}
                                      r={6}
                                      fill="#facc15"
                                      stroke="#0ea5e9"
                                      strokeWidth="2"
                                      style={{ pointerEvents: 'all', cursor: 'ew-resize' }}
                                      title={`Ancho aro ${i + 1}`}
                                      onClick={(e) => e.stopPropagation()}
                                      onPointerDown={(e) => {
                                        setFiguraSeleccionada(f.id);
                                        if (circuitoAnimRef.current) { cancelAnimationFrame(circuitoAnimRef.current); circuitoAnimRef.current = null; }
                                        const p = puntoImagen(e);
                                        if (!p) return;
                                        dragRef.current = { tipo: 'circuitoRadioX', id: f.id, indice: i };
                                        e.currentTarget.setPointerCapture(e.pointerId);
                                      }}
                                    />
                                     <circle
                                       cx={el.x * imgDim.w}
                                       cy={(el.y + (el.ry ?? 0.08)) * imgDim.h}
                                       r={6}
                                       fill="#fb923c"
                                       stroke="#0ea5e9"
                                       strokeWidth="2"
                                       style={{ pointerEvents: 'all', cursor: 'ns-resize' }}
                                       title={`Alto aro ${i + 1}`}
                                       onClick={(e) => e.stopPropagation()}
                                       onPointerDown={(e) => {
                                         setFiguraSeleccionada(f.id);
                                         if (circuitoAnimRef.current) { cancelAnimationFrame(circuitoAnimRef.current); circuitoAnimRef.current = null; }
                                         const p = puntoImagen(e);
                                         if (!p) return;
                                         dragRef.current = { tipo: 'circuitoRadioY', id: f.id, indice: i };
                                         e.currentTarget.setPointerCapture(e.pointerId);
                                       }}
                                     />
                                     <circle
                                       cx={(el.x + Math.cos(((el.rot ?? 270) + (el.hueco ?? 110) / 2) * Math.PI / 180) * (el.rx ?? 0.08)) * imgDim.w}
                                       cy={(el.y + Math.sin(((el.rot ?? 270) + (el.hueco ?? 110) / 2) * Math.PI / 180) * (el.ry ?? 0.08)) * imgDim.h}
                                       r={6}
                                       fill="#f472b6"
                                       stroke="#0ea5e9"
                                       strokeWidth="2"
                                       style={{ pointerEvents: 'all', cursor: 'grab' }}
                                       title={`Girar aro ${i + 1}`}
                                       onClick={(e) => e.stopPropagation()}
                                       onPointerDown={(e) => {
                                         setFiguraSeleccionada(f.id);
                                         if (circuitoAnimRef.current) { cancelAnimationFrame(circuitoAnimRef.current); circuitoAnimRef.current = null; }
                                         const p = puntoImagen(e);
                                         if (!p) return;
                                         dragRef.current = { tipo: 'circuitoRot', id: f.id, indice: i };
                                         e.currentTarget.setPointerCapture(e.pointerId);
                                       }}
                                     />
                                     <circle
                                       cx={(el.x + Math.cos((el.rot ?? 270) * Math.PI / 180) * (el.rx ?? 0.08) * 1.35) * imgDim.w}
                                       cy={(el.y + Math.sin((el.rot ?? 270) * Math.PI / 180) * (el.ry ?? 0.08) * 1.35) * imgDim.h}
                                       r={6}
                                       fill="#a3e635"
                                       stroke="#0ea5e9"
                                       strokeWidth="2"
                                       style={{ pointerEvents: 'all', cursor: 'crosshair' }}
                                       title={`Hueco aro ${i + 1}`}
                                       onClick={(e) => e.stopPropagation()}
                                       onPointerDown={(e) => {
                                         setFiguraSeleccionada(f.id);
                                         if (circuitoAnimRef.current) { cancelAnimationFrame(circuitoAnimRef.current); circuitoAnimRef.current = null; }
                                         const p = puntoImagen(e);
                                         if (!p) return;
                                         dragRef.current = { tipo: 'circuitoHueco', id: f.id, indice: i };
                                         e.currentTarget.setPointerCapture(e.pointerId);
                                       }}
                                     />
                                     {i < (f.elipses || []).length - 1 && (() => {
                                       const b = f.elipses[i + 1];
                                       const tramo = (f.tramos || [])[i] || {};
                                       const pa = tramo.angA != null ? puntoEnElipse(el, imgDim, tramo.angA) : interseccionLineaElipse(el, b, imgDim);
                                       const pb = tramo.angB != null ? puntoEnElipse(b, imgDim, tramo.angB) : interseccionLineaElipse(b, el, imgDim);
                                       if (!pa || !pb) return null;
                                       return (
                                         <>
                                           <circle
                                             cx={pa.x}
                                             cy={pa.y}
                                             r={5}
                                             fill="#2dd4bf"
                                             stroke="#0ea5e9"
                                             strokeWidth="2"
                                             style={{ pointerEvents: 'all', cursor: 'move' }}
                                             title={`Salida del tramo ${i + 1} hacia el aro ${i + 2} (doble clic: automático)`}
                                             onClick={(e) => e.stopPropagation()}
                                             onDoubleClick={(e) => { e.stopPropagation(); actualizarFigura(f.id, { tramos: (figuras.find(ff => ff.id === f.id)?.tramos || []).map((t, j) => j === i ? { ...t, angA: undefined } : t) }); }}
                                             onPointerDown={(e) => {
                                               setFiguraSeleccionada(f.id);
                                               if (circuitoAnimRef.current) { cancelAnimationFrame(circuitoAnimRef.current); circuitoAnimRef.current = null; }
                                               const p = puntoImagen(e);
                                               if (!p) return;
                                               dragRef.current = { tipo: 'circuitoTramoA', id: f.id, indice: i };
                                               e.currentTarget.setPointerCapture(e.pointerId);
                                             }}
                                           />
                                           <circle
                                             cx={pb.x}
                                             cy={pb.y}
                                             r={5}
                                             fill="#818cf8"
                                             stroke="#0ea5e9"
                                             strokeWidth="2"
                                             style={{ pointerEvents: 'all', cursor: 'move' }}
                                             title={`Entrada del tramo ${i + 1} en el aro ${i + 2} (doble clic: automático)`}
                                             onClick={(e) => e.stopPropagation()}
                                             onDoubleClick={(e) => { e.stopPropagation(); actualizarFigura(f.id, { tramos: (figuras.find(ff => ff.id === f.id)?.tramos || []).map((t, j) => j === i ? { ...t, angB: undefined } : t) }); }}
                                             onPointerDown={(e) => {
                                               setFiguraSeleccionada(f.id);
                                               if (circuitoAnimRef.current) { cancelAnimationFrame(circuitoAnimRef.current); circuitoAnimRef.current = null; }
                                               const p = puntoImagen(e);
                                               if (!p) return;
                                               dragRef.current = { tipo: 'circuitoTramoB', id: f.id, indice: i };
                                               e.currentTarget.setPointerCapture(e.pointerId);
                                             }}
                                           />
                                         </>
                                       );
                                     })()}
                                   </g>
                                 ))}
                              </>
                            ) : (
                              <circle
                                cx={f.tipo === 'texto' ? x + anchoTxt / 2 : x + ancho / 2}
                                cy={f.tipo === 'texto' ? y + tamTxt / 2 : y + alto / 2}
                                r={Math.max(8, (f.tipo === 'texto' ? anchoTxt : ancho) * 0.06)}
                                fill="#ffffff"
                                stroke="#0ea5e9"
                                strokeWidth="2"
                                style={{ pointerEvents: 'all', cursor: 'nwse-resize' }}
                                onClick={(e) => e.stopPropagation()}
                                onPointerDown={(e) => {
                                  if (circuloAnimRef.current) { cancelAnimationFrame(circuloAnimRef.current); circuloAnimRef.current = null; }
                                  if (triAnimRef.current) { cancelAnimationFrame(triAnimRef.current); triAnimRef.current = null; if (f.tipo === 'triangulo') actualizarFigura(f.id, { crecimiento: 1 }); }
                                  setFiguraSeleccionada(f.id);
                                  const p = puntoImagen(e);
                                  if (!p) return;
                                  dragRef.current = { tipo: 'resize', id: f.id, fx: f.x, fy: f.y, tipoFig: f.tipo, tamInicial: f.fontSize || 0.06, py: p.y };
                                  e.currentTarget.setPointerCapture(e.pointerId);
                                }}
                              />
                            ))}
                            {sel && f.tipo === 'circulo' && (() => {
                              const rotRad = ((f.rot || 0) * Math.PI) / 180;
                              const radioGiro = alto / 2 + 22;
                              return (
                                <circle
                                  cx={x + Math.sin(rotRad) * radioGiro}
                                  cy={y - Math.cos(rotRad) * radioGiro}
                                  r={8}
                                  fill="#f472b6"
                                  stroke="#0ea5e9"
                                  strokeWidth="2"
                                  style={{ pointerEvents: 'all', cursor: 'grab' }}
                                  title="Girar círculo (arrastra para rotar)"
                                  onClick={(e) => e.stopPropagation()}
                                  onPointerDown={(e) => {
                                    setFiguraSeleccionada(f.id);
                                    if (circuloAnimRef.current) { cancelAnimationFrame(circuloAnimRef.current); circuloAnimRef.current = null; }
                                    dragRef.current = { tipo: 'circuloRot', id: f.id };
                                    e.currentTarget.setPointerCapture(e.pointerId);
                                  }}
                                />
                              );
                            })()}
                          </g>
                        );
                      })}
                      {modoPolilinea && puntosPolilinea.length > 0 && (
                        <g style={{ pointerEvents: 'none' }}>
                          {puntosPolilinea.length > 1 && (
                            <polyline points={puntosPolilinea.map(p => `${p.x * imgDim.w},${p.y * imgDim.h}`).join(' ')} fill="none" stroke="#38bdf8" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" strokeDasharray="4,3" />
                          )}
                          {puntosPolilinea.map((p, i) => (
                            <circle key={i} cx={p.x * imgDim.w} cy={p.y * imgDim.h} r="6" fill="#38bdf8" stroke="#ffffff" strokeWidth="2" />
                          ))}
                        </g>
                      )}
                       {modoCuadrado && puntosCuadrado.length > 0 && (
                         <g style={{ pointerEvents: 'none' }}>
                           {puntosCuadrado.length > 1 && (
                             <polyline points={puntosCuadrado.map(p => p.x * imgDim.w + ',' + p.y * imgDim.h).join(' ')} fill="none" stroke="#f97316" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" strokeDasharray="4,3" />
                           )}
                           {puntosCuadrado.length === 4 && (
                             <line x1={puntosCuadrado[3].x * imgDim.w} y1={puntosCuadrado[3].y * imgDim.h} x2={puntosCuadrado[0].x * imgDim.w} y2={puntosCuadrado[0].y * imgDim.h} stroke="#f97316" strokeWidth="3" strokeDasharray="4,3" />
                           )}
                           {puntosCuadrado.map((p, i) => (
                             <circle key={i} cx={p.x * imgDim.w} cy={p.y * imgDim.h} r="6" fill="#f97316" stroke="#ffffff" strokeWidth="2" />
                           ))}
                         </g>
                       )}
                    </svg>
                  )}
                </div>
                <span style={{ fontFamily: 'var(--font-mono, JetBrains Mono, monospace)', fontWeight: 700, fontSize: '0.8rem', color: '#94a3b8' }}>
                    Captura {formatoTiempo(capturaSeleccionada.tiempo)}
                  </span>
                </div>
              </div>
            ) : (
              <span style={{ fontFamily: 'Inter, sans-serif', fontWeight: 700, color: '#94a3b8' }}>Edición</span>
            )}
          </div>
        </div>
      ) : (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '1.5rem', padding: '2rem' }}>
          <div style={{ width: '100%', maxWidth: '900px', display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
            <input
              ref={imagenInputRef}
              type="file"
              accept="image/*,video/*"
              style={{ display: 'none' }}
              onChange={async (e) => {
                const original = e.target.files?.[0];
                if (!original) return;
                const esVideo = esVideoFile(original);
                if (esVideo) {
                  const file = await prepararVideoSinAudio(original);
                  e.target.value = '';
                  if (!file) return;
                  const url = URL.createObjectURL(file);
                  const nueva = { id: Date.now(), videoUrl: url, imagenUrl: null, concepto: file.name || '', duracion: null };
                    duracionDeVideo(url).then((d) => { if (d > 0) setFilasMontaje(prev => prev.map(f => f.id === nueva.id ? { ...f, duracion: d } : f)); }).catch(() => {});
                  setFilasMontaje(prev => {
                    const ixSel = filaSelMontaje != null ? prev.findIndex(f => f.id === filaSelMontaje) : -1;
                    const ixChk = ixSel >= 0 ? ixSel : prev.findIndex(f => lineasSelMontaje[f.id]);
                    if (ixChk < 0) return [...prev, nueva];
                    const copy = [...prev];
                    copy.splice(ixChk + 1, 0, nueva);
                    return copy;
                  });
                  e.target.value = '';
                  return;
                }
                const reader = new FileReader();
                reader.onload = () => {
                  const dataUrl = reader.result;
                const nueva = { id: Date.now(), tipo: 'imagen', imagenUrl: dataUrl, videoUrl: null, concepto: '', duracion: 4 };
                setFilasMontaje(prev => {
                  const ixSel = filaSelMontaje != null ? prev.findIndex(f => f.id === filaSelMontaje) : -1;
                  const ixChk = ixSel >= 0 ? ixSel : prev.findIndex(f => lineasSelMontaje[f.id]);
                  if (ixChk < 0) return [...prev, nueva];
                  const copy = [...prev];
                  copy.splice(ixChk + 1, 0, nueva);
                  return copy;
                });
                };
                reader.readAsDataURL(original);
                e.target.value = '';
              }}
            />
            <button
              onClick={() => regenerarVideosAnim()}
              disabled={progresoRegen !== null}
              title="Regenerar todos los vídeos de animación a 25 fps (los de antes iban a 30 y daban tirones)"
              style={{ background: '#8b5cf6', border: 'none', borderRadius: '8px', padding: '0.5rem 1rem', fontFamily: 'Inter, sans-serif', fontWeight: 700, fontSize: '0.8rem', color: '#ffffff', cursor: progresoRegen !== null ? 'wait' : 'pointer', opacity: progresoRegen !== null ? 0.7 : 1 }}
            >
              {progresoRegen !== null ? `Generando ${progresoRegen}%` : 'Regenerar vídeos'}
            </button>
            <button
              onClick={async () => {
                if (serverOn) { await comprobarServidor(); return; }
                setAviso('Iniciando servidor de recorte...');
                try {
                  const r = await fetch('/iniciar-servidor');
                  if (!r.ok) { setAviso('Solo disponible en localhost'); return; }
                  const d = await r.json().catch(() => ({}));
                  if (d && d.ok) setAviso(d.ya ? 'Servidor ya en marcha (puerto 3001)' : 'Servidor iniciado (puerto 3001)');
                  else setAviso('No se pudo iniciar el servidor' + (d && d.error ? ': ' + d.error : ''));
                } catch (e) {
                  setAviso('Solo disponible en localhost');
                }
                await comprobarServidor();
              }}
              title={serverOn ? 'Servidor conectado (pulsar para re-comprobar)' : 'Servidor desconectado (pulsar para iniciar)'}
              style={{ background: serverOn ? '#16a34a' : '#334155', border: 'none', borderRadius: '8px', padding: '0.5rem 1rem', fontFamily: 'Inter, sans-serif', fontWeight: 700, fontSize: '0.8rem', color: '#ffffff', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '0.5rem' }}
            >
              <span style={{ width: '0.6rem', height: '0.6rem', borderRadius: '50%', background: serverOn ? '#4ade80' : '#ef4444', display: 'inline-block' }} />
              Servidor {serverOn ? 'ON' : serverOn === false ? 'OFF' : '···'}
            </button>
            <button onClick={() => imagenInputRef.current?.click()} style={{ background: '#1e293b', border: '1px solid #334155', borderRadius: '8px', padding: '0.5rem 1rem', fontFamily: 'Inter, sans-serif', fontWeight: 700, fontSize: '0.8rem', color: '#e2e8f0', cursor: 'pointer' }}>Imagen / Video</button>
            <button
              onClick={() => setShowTransiciones(true)}
              style={{ background: '#1e293b', border: '1px solid #334155', borderRadius: '8px', padding: '0.5rem 1rem', fontFamily: 'Inter, sans-serif', fontWeight: 700, fontSize: '0.8rem', color: '#e2e8f0', cursor: 'pointer' }}
            >Transiciones</button>
            {showTransiciones && (
              <div onClick={() => setShowTransiciones(false)} style={{ position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, background: 'rgba(2,6,23,0.7)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 120 }}>
                <div onClick={(e) => e.stopPropagation()} style={{ background: '#0f172a', border: '1px solid #334155', borderRadius: '12px', padding: '1.2rem 1.4rem', width: '360px', display: 'flex', flexDirection: 'column', gap: '0.7rem' }}>
                  <div style={{ color: '#e2e8f0', fontWeight: 800, fontSize: '0.95rem', textTransform: 'uppercase', letterSpacing: '0.05em', textAlign: 'center', fontFamily: 'Inter, sans-serif' }}>Transiciones</div>
                  {[
                    { id: 'crossfade', nombre: 'Fundido cruzado' },
                    { id: 'negro', nombre: 'Fundido a negro' },
                    { id: 'flash', nombre: 'Flash blanco' },
                    { id: 'slide-left', nombre: 'Deslizar izquierda' },
                    { id: 'slide-right', nombre: 'Deslizar derecha' },
                    { id: 'zoom-in', nombre: 'Zoom entrada' },
                    { id: 'wipe', nombre: 'Barrido' },
                  ].map(m => (
                    <div key={m.id} onClick={() => { setModeloTransSel(m.id); insertarTransicion(m.id, durTrans[m.id], false, false); }} title="Aplicar esta transición" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', background: modeloTransSel === m.id ? 'rgba(250,204,21,0.85)' : '#1e293b', border: '1px solid #334155', borderRadius: '8px', padding: '0.5rem 0.7rem', cursor: 'pointer' }}>
                      <span style={{ flex: 1, color: modeloTransSel === m.id ? '#0f172a' : '#e2e8f0', fontWeight: 800, fontSize: '0.8rem', fontFamily: 'Inter, sans-serif' }}>{m.nombre}</span>
                      <button onClick={(e) => { e.stopPropagation(); setDurTrans(p => ({ ...p, [m.id]: Math.max(0.3, Math.round((p[m.id] - 0.5) * 10) / 10) })); }} style={{ background: '#f97316', color: '#fff', fontWeight: 900, fontSize: '0.8rem', border: 'none', borderRadius: '6px', width: '24px', height: '24px', cursor: 'pointer', lineHeight: 1 }}>-</button>
                      <span style={{ color: modeloTransSel === m.id ? '#0f172a' : '#22c55e', fontFamily: 'var(--font-mono, monospace)', fontWeight: 700, fontSize: '0.75rem', minWidth: '44px', textAlign: 'center' }}>{durTrans[m.id]}s</span>
                      <button onClick={(e) => { e.stopPropagation(); setDurTrans(p => ({ ...p, [m.id]: Math.round((p[m.id] + 0.5) * 10) / 10 })); }} style={{ background: '#22c55e', color: '#fff', fontWeight: 900, fontSize: '0.8rem', border: 'none', borderRadius: '6px', width: '24px', height: '24px', cursor: 'pointer', lineHeight: 1 }}>+</button>
                    </div>
                  ))}
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', background: '#1e293b', border: '1px solid #334155', borderRadius: '8px', padding: '0.5rem 0.7rem' }}>
                    <div
                      onClick={() => {
                        const v = !todasTrans;
                        setTodasTrans(v);
                        if (v) {
                          const modelo = modeloTransSel || 'crossfade';
                          setModeloTransSel(modelo);
                          insertarTransicion(modelo, durTrans[modelo] ?? durTrans.crossfade, true, false);
                        }
                        else setFilasMontaje(prev => prev.filter(f => f.tipo !== 'transicion'));
                      }}
                      title="Transiciones en todas las líneas"
                      style={{ width: '18px', height: '18px', borderRadius: '4px', border: '1px solid #64748b', background: todasTrans ? '#22c55e' : 'transparent', cursor: 'pointer', flexShrink: 0 }}
                    />
                    <span style={{ color: '#e2e8f0', fontWeight: 800, fontSize: '0.8rem', fontFamily: 'Inter, sans-serif', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Todas</span>
                  </div>
                  <button onClick={() => setShowTransiciones(false)} style={{ background: '#334155', border: 'none', borderRadius: '8px', padding: '0.5rem 1rem', fontFamily: 'Inter, sans-serif', fontWeight: 800, fontSize: '0.8rem', color: '#ffffff', textTransform: 'uppercase', cursor: 'pointer' }}>Cerrar</button>
                </div>
              </div>
            )}
            {showModalDescarga && (() => {
              const marcadas = filasMontaje.filter(f => lineasSelMontaje[f.id] && (f.imagenUrl || f.videoUrl || (f.inicio != null && f.fin != null) || f.tipo === 'transicion'));
              return (
                <div onClick={() => setShowModalDescarga(false)} style={{ position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, background: 'rgba(2,6,23,0.7)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 120 }}>
                  <div onClick={(e) => e.stopPropagation()} style={{ background: '#0f172a', border: '1px solid #334155', borderRadius: '12px', padding: '1.2rem 1.4rem', width: '380px', display: 'flex', flexDirection: 'column', gap: '0.7rem' }}>
                    <div style={{ color: '#e2e8f0', fontWeight: 800, fontSize: '0.95rem', textTransform: 'uppercase', letterSpacing: '0.05em', textAlign: 'center', fontFamily: 'Inter, sans-serif' }}>Descargar</div>
                    <div style={{ color: '#94a3b8', fontSize: '0.75rem', textAlign: 'center', fontFamily: 'Inter, sans-serif' }}>{marcadas.length} {marcadas.length === 1 ? 'linea marcada' : 'lineas marcadas'}
                      {' · '}{marcadas.filter(l => l.tipo === 'transicion').length} fundidos · {marcadas.filter(l => l.tipo === 'imagen').length} imagenes · {marcadas.filter(l => l.tipo !== 'transicion' && l.tipo !== 'imagen').length} clips
                    </div>
                    <button
                      onClick={async () => {
                        setShowModalDescarga(false);
                        const clips = marcadas.filter(l => l && l.tipo !== 'transicion' && (l.imagenUrl || l.videoUrl || (l.inicio != null && l.fin != null)));
                        if (!clips.length) { setAviso('Nada que descargar'); return; }
                        // Se prepara el video de partida una vez y se reutiliza
                        // en todos los clips: releerlo entero por cada corte
                        // multiplicaba el tiempo de espera por el numero de
                        // clips marcados.
                        const baseSrcMontaje = cortesVideoUrl || videoUrlCortes || videoUrl;
                        let baseMontaje = null;
                        if (baseSrcMontaje) {
                          baseMontaje = document.createElement('video');
                          baseMontaje.muted = true; baseMontaje.playsInline = true;
                          baseMontaje.preload = 'auto'; baseMontaje.src = baseSrcMontaje;
                          baseMontaje.style.cssText = 'position:fixed;opacity:0.01;pointerEvents:none;width:1px;height:1px;left:0;top:0;';
                          document.body.appendChild(baseMontaje);
                          await new Promise((res) => {
                            let listo = false;
                            const fin = () => { if (listo) return; listo = true; res(); };
                            baseMontaje.onloadedmetadata = fin;
                            baseMontaje.onerror = fin;
                            setTimeout(fin, 4000);
                          });
                        }
        // Un clip que falle no puede tirar el resto: se anota y se sigue.
        // Antes el bucle no tenia proteccion: un fallo en el segundo clip
        // dejaba el resto sin descargar y no se decia nada.
        const fallos = [];
        let hechos = 0;
        let cancelado = false;
        try {
          for (let i = 0; i < clips.length; i++) {
            const nombre = (clips[i].concepto || '').trim() || `video_${i + 1}`;
            try {
              await descargarDesdeMontaje([clips[i]], nombre, baseMontaje);
              if (cancelarDescargaRef.current) { cancelado = true; break; }
              hechos++;
            } catch (e) {
              const m = String((e && e.message) || e || 'error desconocido').slice(0, 90);
              fallos.push(`${i + 1} (${nombre}): ${m}`);
              console.warn('Clip ' + (i + 1) + ' fallo:', e);
            }
            // Pausa para que el 100% de cada corte se vea antes
            // de empezar el siguiente (si no, lo pisa al momento).
            if (i < clips.length - 1) await new Promise(r => setTimeout(r, 1000));
          }
        } finally {
          try { baseMontaje && baseMontaje.pause(); } catch (_) {}
          try { if (baseMontaje && baseMontaje.parentNode) baseMontaje.parentNode.removeChild(baseMontaje); } catch (_) {}
        }
        try {
          const resumen = `${hechos} de ${clips.length} descargados`;
          setAviso(cancelado ? resumen + ' (cancelado)' : (fallos.length ? resumen + '. Fallos: ' + fallos.join(' | ') : resumen + '.'));
        } catch (_) {}
                      }}
                      disabled={descargandoMontaje}
                      style={{ background: '#22c55e', border: 'none', borderRadius: '8px', padding: '0.6rem 1rem', fontFamily: 'Inter, sans-serif', fontWeight: 800, fontSize: '0.8rem', color: '#ffffff', textTransform: 'uppercase', cursor: descargandoMontaje ? 'wait' : 'pointer', textAlign: 'center' }}
                    >
                      Descargar cada uno por separado
                    </button>
                    <button
                      onClick={async () => {
                        setShowModalDescarga(false);
                        // Se pide destino ANTES de empezar. Si el navegador lo
                        // soporta, el montage se escribe en disco segun se
                        // graba y no se guarda entero en memoria. Si no, se cae
                        // a la via de siempre.
                        const nombreSugerido = (() => {
                          try {
                            const n = (videosBD && videosBD[0] && videosBD[0].nombre) ? String(videosBD[0].nombre).replace(/\.[^.]+$/, '') : '';
                            const m = n || (archivoCortes && archivoCortes.name ? String(archivoCortes.name).replace(/\.[^.]+$/, '') : '') || (archivo && archivo.name ? String(archivo.name).replace(/\.[^.]+$/, '') : '') || 'montaje';
                            return m;
                          } catch (_) { return 'montaje'; }
                        })();
                        const destino = await pedirFicheroEnDisco(nombreSugerido, mimeDescarga().ext);
                        // Sin destino en disco el montaje entero iría a memoria
                        // (chunks + Blob + subida + reindexado): en montajes de
                        // varios minutos eso cuelga la pestaña. Mejor avisar.
                        if (!destino) { setAviso('Descarga cancelada: elige un destino para guardar el montaje.'); return; }
                        // Pre-cargar el video base (igual que en "por separado")
                        // para que la duracion sea correcta y no se corte a 27s.
                        const baseSrcMontaje = cortesVideoUrl || videoUrlCortes || videoUrl;
                        let baseMontaje = null;
                        if (baseSrcMontaje) {
                          baseMontaje = document.createElement('video');
                          baseMontaje.muted = true; baseMontaje.playsInline = true;
                          baseMontaje.preload = 'auto'; baseMontaje.src = baseSrcMontaje;
                          baseMontaje.style.cssText = 'position:fixed;opacity:0.01;pointerEvents:none;width:1px;height:1px;left:0;top:0;';
                          document.body.appendChild(baseMontaje);
                          await new Promise((res) => {
                            let listo = false;
                            const fin = () => { if (listo) return; listo = true; res(); };
                            baseMontaje.onloadedmetadata = fin;
                            baseMontaje.onerror = fin;
                            setTimeout(fin, 4000);
                          });
                        }
                        try {
                          await descargarDesdeMontaje(marcadas, null, baseMontaje, destino);
                        } finally {
                          try { baseMontaje && baseMontaje.pause(); } catch (_) {}
                          try { if (baseMontaje && baseMontaje.parentNode) baseMontaje.parentNode.removeChild(baseMontaje); } catch (_) {}
                        }
                      }}
                      disabled={descargandoMontaje}
                      style={{ background: '#0ea5e9', border: 'none', borderRadius: '8px', padding: '0.6rem 1rem', fontFamily: 'Inter, sans-serif', fontWeight: 800, fontSize: '0.8rem', color: '#ffffff', textTransform: 'uppercase', cursor: descargandoMontaje ? 'wait' : 'pointer', textAlign: 'center' }}
                    >
                      Descargar todo junto
                    </button>
                    <button onClick={() => setShowModalDescarga(false)} style={{ background: '#334155', border: 'none', borderRadius: '8px', padding: '0.5rem 1rem', fontFamily: 'Inter, sans-serif', fontWeight: 800, fontSize: '0.8rem', color: '#ffffff', textTransform: 'uppercase', cursor: 'pointer' }}>Cancelar</button>
                  </div>
                </div>
              );
            })()}
            <button
              onClick={() => {
                const marcadas = filasMontaje.filter(f => lineasSelMontaje[f.id] && (f.imagenUrl || f.videoUrl || (f.inicio != null && f.fin != null) || f.tipo === 'transicion'));
                if (!marcadas.length) { setAviso('Marca el cuadrado de la fila para descargar'); return; }
                setShowModalDescarga(true);
              }}
              disabled={descargandoMontaje || optimizando}
              title="Descargar el montaje de las filas marcadas"
              style={{ background: (descargandoMontaje || optimizando) ? '#166534' : '#16a34a', border: 'none', borderRadius: '8px', padding: '0.5rem 1rem', fontFamily: 'Inter, sans-serif', fontWeight: 700, fontSize: '0.8rem', color: '#ffffff', cursor: (descargandoMontaje || optimizando) ? 'wait' : 'pointer', display: 'flex', alignItems: 'center', gap: '0.5rem' }}
            >
              {((descargandoMontaje || optimizando) || progresoDescarga >= 100) && <span style={{ fontFamily: 'monospace' }}>{pctDescargaTotal()}%</span>}
              Descargar
            </button>
            <button
              onClick={() => {
                try { cancelarDescargaRef.current = true; } catch (_) {}
                try { if (xhrDescargaRef.current) xhrDescargaRef.current.abort(); } catch (_) {}
                try { setAviso('Cancelando descarga…'); } catch (_) {}
              }}
              disabled={!descargandoMontaje && !optimizando}
              title="Cancelar la descarga en curso"
              style={{ background: (!descargandoMontaje && !optimizando) ? '#475569' : '#dc2626', border: 'none', borderRadius: '8px', padding: '0.5rem 1rem', fontFamily: 'Inter, sans-serif', fontWeight: 700, fontSize: '0.8rem', color: '#ffffff', cursor: (!descargandoMontaje && !optimizando) ? 'default' : 'pointer', display: 'flex', alignItems: 'center', gap: '0.5rem' }}
            >
              Cancelar
            </button>
            <button
              onClick={() => exportarMontaje()}
              style={{ background: '#0ea5e9', border: 'none', borderRadius: '8px', padding: '0.5rem 1rem', fontFamily: 'Inter, sans-serif', fontWeight: 700, fontSize: '0.8rem', color: '#ffffff', cursor: 'pointer' }}
            >
              Exportar
            </button>
            <button
              onClick={async () => {
                if (!window.confirm('¿Limpiar TODO? Se eliminarán base de datos, vídeos, cortes, montaje, capturas, notas y la sesión guardada. Esta acción no se puede deshacer.')) return;
                try { borrarVideosCopiados(); } catch (_) {}
                try { await borrarTodoLocal(); } catch (_) {}
                window.location.reload();
              }}
              title="Borra todos los datos locales y recarga la aplicación"
              style={{ background: '#dc2626', border: 'none', borderRadius: '8px', padding: '0.5rem 1rem', fontFamily: 'Inter, sans-serif', fontWeight: 700, fontSize: '0.8rem', color: '#ffffff', cursor: 'pointer', marginLeft: 'auto' }}
            >
              Limpiar
            </button>
            {(() => {
              // Duración real estimada de las líneas marcadas: periodos +
              // animaciones + imágenes − d/2 de cada fundido (lo que muestra
              // el informe al descargar).
              const seleccionadas = filasMontaje.filter(f => lineasSelMontaje[f.id]);
              const est = estimarDuracionMontaje(seleccionadas, {
                capturas,
                videoDur: duracion,
                baseDisponible: !!(cortesVideoUrl || videoUrlCortes || videoUrl),
              });
              const desglose = [
                'periodos ' + est.periodos.toFixed(1) + ' s',
                'animaciones ' + est.animaciones.toFixed(1) + ' s',
                'imágenes ' + est.imagenes.toFixed(1) + ' s',
                'clip ' + est.clips.toFixed(1) + ' s',
                'recorte final ' + est.recorteFinal.toFixed(1) + ' s',
                'fundidos −' + est.fundidos.toFixed(1) + ' s',
              ].join(' · ');
              return (
                <>
                <div
                  title={'Duración real estimada (la que informa la descarga): ' + desglose
                    + (est.sinMetraje.length ? '\nSin metraje: ' + est.sinMetraje.join(', ') : '')
                    + (est.motivo ? '\nNo estimable: ' + est.motivo : '')}
                  style={{ background: '#0f172a', border: '1px solid #334155', borderRadius: '8px', padding: '0.5rem 1rem', display: 'flex', alignItems: 'center', gap: '0.5rem', whiteSpace: 'nowrap' }}
                >
                  <span style={{ color: '#94a3b8', fontFamily: 'Inter, sans-serif', fontWeight: 700, fontSize: '0.7rem', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Real</span>
                  <span style={{ fontFamily: 'var(--font-mono, JetBrains Mono, monospace)', fontWeight: 700, fontSize: '0.8rem', color: est.motivo ? '#94a3b8' : '#38bdf8' }}>{est.motivo ? '—' : formatoTiempo(est.segundos)}</span>
                </div>
                <button
                  onClick={async () => {
                    if (!window.confirm('Se borrarán del servidor el vídeo y las animaciones, y se cerrará la aplicación. ¿Continuar?')) return;
                    setAviso('Limpiando el servidor y cerrando…');
                    try {
                      const r = await fetchConTimeout(SERVIDOR_MONTAJE + '/api/cerrar', { method: 'POST' }, 15000);
                      if (!r || !r.ok) throw new Error('el servidor no respondió');
                      await r.json().catch(() => null);
                    } catch (e) {
                      setAviso('No se pudo limpiar el servidor (' + ((e && e.message) || e) + ')');
                      return;
                    }
                    // window.close() solo funciona en pestañas abiertas por
                    // script: si el navegador lo bloquea, al menos sacamos la
                    // aplicación de la pantalla dejando la pestaña en blanco.
                    try { window.close(); } catch (_) {}
                    setTimeout(() => { try { if (!window.closed) window.location.replace('about:blank'); } catch (_) {} }, 500);
                  }}
                  title="Borra el vídeo y las animaciones del servidor y cierra la aplicación"
                  style={{ background: '#7f1d1d', border: '1px solid #ef4444', borderRadius: '8px', padding: '0.5rem 0.9rem', fontFamily: 'Inter, sans-serif', fontWeight: 800, fontSize: '0.7rem', color: '#ffffff', letterSpacing: '0.05em', cursor: 'pointer', whiteSpace: 'nowrap' }}
                >CERRAR</button>
                </>
              );
            })()}
          </div>
          {informeDescarga && (
            <div style={{ width: '100%', maxWidth: '900px', display: 'flex', justifyContent: 'flex-end' }}>
              <div style={{ color: '#94a3b8', fontSize: '0.72rem', fontFamily: 'Inter, sans-serif', lineHeight: 1.35, whiteSpace: 'nowrap', marginRight: '6rem' }}>
                {informeDescarga}
              </div>
            </div>
          )}
          <div style={{ display: 'flex', gap: '1rem', width: '100%', maxWidth: '1600px', alignItems: 'flex-start' }}>
          <div style={{ flex: '0 0 auto', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <div
                onClick={() => setLineasSelMontaje(prev => {
                  const todas = filasMontaje.length > 0 && filasMontaje.every(f => prev[f.id]);
                  if (todas) return {};
                  const o = {};
                  filasMontaje.forEach(f => { o[f.id] = true; });
                  return o;
                })}
                title="Seleccionar todas las líneas"
                style={{ width: '18px', height: '18px', borderRadius: '4px', border: '1px solid #64748b', background: (filasMontaje.length > 0 && filasMontaje.every(f => lineasSelMontaje[f.id])) ? '#22c55e' : 'transparent', cursor: 'pointer', flexShrink: 0 }}
              />
              <span style={{ color: '#94a3b8', fontWeight: 700, fontSize: '0.7rem', fontFamily: 'Inter, sans-serif', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Todas</span>
            </div>
            {(filasMontaje.length === 0 ? null : filasMontaje.map((fila, i) => (
              <div key={fila.id} draggable
                onClick={(e) => { if (e.target.closest('button,input,video,img,[data-sq]')) return; if (arrastreRecienteRef.current) { arrastreRecienteRef.current = false; return; } setFilaSelMontaje(fila.id); reproducirFilaMontaje(fila); }}
                onMouseDown={(e) => { if (e.target.closest('button,input,video,img,[data-sq]')) return; setLineaArrastre(i); }}
                onMouseUp={() => { if (!lineaArrastrandoRef.current) setLineaArrastre(null); }}
                onDragStart={() => { lineaArrastrandoRef.current = true; arrastreRecienteRef.current = true; setLineaArrastre(i); }}
                onDragOver={(e) => { e.preventDefault(); }}
                onDrop={() => {
                  lineaArrastrandoRef.current = false;
                  if (lineaArrastre === null || lineaArrastre === i) { setLineaArrastre(null); return; }
                  const idMovida = filasMontaje[lineaArrastre] ? filasMontaje[lineaArrastre].id : null;
                  setFilasMontaje(prev => {
                    const copy = [...prev];
                    const [moved] = copy.splice(lineaArrastre, 1);
                    copy.splice(i, 0, moved);
                    return copy;
                  });
                  if (idMovida != null) setLineasSelMontaje(prev => { const c = { ...prev }; delete c[idMovida]; return c; });
                  setLineaArrastre(null);
                }}
                onDragEnd={() => { lineaArrastrandoRef.current = false; setLineaArrastre(null); }}
                title="Arrastra para mover la fila (clic para seleccionar)"
                style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', background: (filaSelMontaje === fila.id || lineaArrastre === i) ? 'rgba(250,204,21,0.45)' : fila.tipo === 'transicion' ? 'rgba(209,213,219,0.7)' : (fila.imagenUrl || fila.tipo === 'imagen' || capsEditadasDeLinea(fila).length > 0) ? 'rgba(236,72,153,0.35)' : '#1e293b', border: '1px solid #334155', borderRadius: '8px', padding: '0.5rem 0.8rem', flexWrap: 'nowrap', overflowX: 'auto', maxWidth: '100%', width: '100%', cursor: 'grab', opacity: lineaArrastre === i ? 0.5 : 1 }}>
                {fila.tipo !== 'transicion' && fila.tipo !== 'imagen' && (() => { const k = claveNumCorte(fila); return (<span onClick={(e) => { e.stopPropagation(); toggleCorteNumAzul(k); }} title={corteNumAzul[k] ? 'Pulsar para quitar el círculo azul' : 'Pulsar para marcar el corte'} style={{ width: '24px', height: '24px', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, cursor: 'pointer', borderRadius: '50%', fontWeight: 900, fontSize: '0.8rem', background: corteNumAzul[k] ? '#38bdf8' : 'transparent', color: corteNumAzul[k] ? '#0f172a' : '#e2e8f0' }}>{fila.numCorte ?? filasMontaje.slice(0, i + 1).filter(f => f.tipo !== 'transicion' && f.tipo !== 'imagen').length}</span>); })()}
                <div
                  data-sq="1"
                  onClick={(e) => { e.stopPropagation(); setLineasSelMontaje(prev => ({ ...prev, [fila.id]: !prev[fila.id] })); }}
                  title="Seleccionar línea"
                  style={{ width: '18px', height: '18px', borderRadius: '4px', border: '1px solid #64748b', background: lineasSelMontaje[fila.id] ? '#22c55e' : 'transparent', cursor: 'pointer', flexShrink: 0 }}
                />
                {(() => {
                  const listaEd = capsEditadasDeLinea(fila);
                  if (listaEd.length === 0) return null;
                  return (
                    <div style={{ display: 'flex', gap: '0.35rem', flexShrink: 0 }}>
                      {listaEd.map((capEd) => (
                        <div key={capEd.id} style={{ position: 'relative', flexShrink: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '2px' }}>
                          <div style={{ position: 'relative' }}>
                          <img src={capEd.dataUrl} alt="Imagen editada" title="Abrir en Edición" draggable={false}
                            onClick={() => { setCapturaSeleccionada(capEd); setFiguras(normalizarFiguras(capEd.figuras)); setFiguraSeleccionada(null); setCapturaGuardada(null); setImgDim(null); setHoja('Edición'); }}
                            style={{ width: '80px', borderRadius: '4px', border: '1px solid #38bdf8', cursor: 'pointer', display: 'block' }} />
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              eliminarCaptura(capEd.id);
                            }}
                            title="Borrar animación"
                            style={{ position: 'absolute', top: '2px', right: '2px', width: '18px', height: '18px', background: '#dc2626', border: 'none', borderRadius: '5px', color: '#ffffff', fontWeight: 900, fontSize: '0.7rem', lineHeight: '18px', textAlign: 'center', cursor: 'pointer', padding: '0' }}
                          >×</button>
                          </div>
                          {capEd.tiempo != null && (
                            <span style={{ fontFamily: 'var(--font-mono, JetBrains Mono, monospace)', fontWeight: 700, fontSize: '0.6rem', color: '#94a3b8' }}>{formatoTiempo(capEd.tiempo)}</span>
                          )}
                        </div>
                      ))}
                    </div>
                  );
                })()}
                {fila.inicio != null && fila.fin != null && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.3rem' }}>
                    <span style={{ color: '#ffffff', fontWeight: 700, fontSize: '0.75rem', fontFamily: 'var(--font-mono, monospace)', whiteSpace: 'nowrap', display: 'inline-flex', alignItems: 'center', gap: '0.15rem' }}>
                      <input
                        key={`ini-${fila.id}-${fila.inicio}`}
                        defaultValue={formatoTiempo(aMinutoPartido(fila.inicio))}
                        onClick={(e) => { e.stopPropagation(); setFilaSelMontaje(fila.id); setSelPeriodoMontaje(`${fila.id}-ini`); reproducirFilaMontaje(fila); const v = previewVideoRef.current; if (v) { try { v.currentTime = Math.max(0, fila.inicio); } catch (_) {} } }}
                        onBlur={(e) => {
                          e.stopPropagation();
                          const segsMin = parsearTiempo(e.target.value);
                          const segs = segsMin == null ? null : segsMin + offsetDeVideo(fila.inicio);
                          if (segs == null || segs < 0 || segs >= fila.fin) { e.target.value = formatoTiempo(aMinutoPartido(fila.inicio)); return; }
                          if (segs === fila.inicio) return;
                          const nuevo = segs;
                          const dur = fila.fin - nuevo;
                          const oldKey = String(fila.inicio);
                          const cortesIdx = cortes.indexOf(fila.inicio);
                          if (cortesIdx !== -1) { setCortes(prev => prev.map((c, idx) => idx === cortesIdx ? nuevo : c)); setDuracionCortes(prev => { const c = { ...prev }; delete c[oldKey]; c[String(nuevo)] = dur; return c; }); setNombreCortes(prev => { const c = { ...prev }; if (oldKey in c) { c[String(nuevo)] = c[oldKey]; delete c[oldKey]; } return c; }); setAccionCortes(prev => { const c = { ...prev }; if (oldKey in c) { c[String(nuevo)] = c[oldKey]; delete c[oldKey]; } return c; }); setCortesEditados(prev => { const c = { ...prev }; if (oldKey in c) { c[String(nuevo)] = c[oldKey]; delete c[oldKey]; } return c; }); setFotoPorCorte(prev => { const c = { ...prev }; if (oldKey in c) { c[String(nuevo)] = c[oldKey]; delete c[oldKey]; } return c; }); }
                          setFilasMontaje(prev => prev.map(f => f.id !== fila.id ? f : { ...f, inicio: nuevo, duracion: dur }));
                          requestAnimationFrame(() => { const v = previewVideoRef.current; if (v) { try { v.currentTime = nuevo; } catch (_) {} } });
                        }}
                        title="Inicio del corte (escribe MM:SS)"
                        style={{ background: '#0f172a', border: '1px solid #334155', borderRadius: '4px', color: selPeriodoMontaje === `${fila.id}-ini` ? '#ef4444' : '#ffffff', fontFamily: 'inherit', fontWeight: 700, fontSize: '0.75rem', width: '48px', textAlign: 'center', padding: '0.1rem 0.2rem', outline: 'none', cursor: 'text' }}
                      />
                      —
                      <input
                        key={`fin-${fila.id}-${fila.fin}`}
                        defaultValue={formatoTiempo(aMinutoPartido(fila.fin))}
                        onClick={(e) => { e.stopPropagation(); setFilaSelMontaje(fila.id); setSelPeriodoMontaje(`${fila.id}-fin`); reproducirFilaMontaje(fila, false); const v = previewVideoRef.current; if (v) { try { v.currentTime = Math.max(0, fila.fin); } catch (_) {} } }}
                        onBlur={(e) => {
                          e.stopPropagation();
                          const segsMin = parsearTiempo(e.target.value);
                          const segs = segsMin == null ? null : segsMin + offsetDeVideo(fila.fin);
                          if (segs == null || segs <= fila.inicio) { e.target.value = formatoTiempo(aMinutoPartido(fila.fin)); return; }
                          if (segs === fila.fin) return;
                          const dur = segs - fila.inicio;
                          setFilasMontaje(prev => prev.map(f => f.id !== fila.id ? f : { ...f, fin: segs, duracion: dur }));
                          setDuracionCortes(prev => ({ ...prev, [String(fila.inicio)]: dur }));
                          requestAnimationFrame(() => { const v = previewVideoRef.current; if (v) { try { v.currentTime = segs; } catch (_) {} } });
                        }}
                        title="Fin del corte (escribe MM:SS)"
                        style={{ background: '#0f172a', border: '1px solid #334155', borderRadius: '4px', color: selPeriodoMontaje === `${fila.id}-fin` ? '#ef4444' : '#ffffff', fontFamily: 'inherit', fontWeight: 700, fontSize: '0.75rem', width: '48px', textAlign: 'center', padding: '0.1rem 0.2rem', outline: 'none', cursor: 'text' }}
                      />
                    </span>
                  </div>
                )}
                {fila.accion && (
                  <span title="Tipo de acción (viene de futbol)" style={{ background: '#334155', color: '#ffffff', borderRadius: '4px', padding: '0.15rem 0.35rem', fontSize: '0.6rem', fontWeight: 700, fontFamily: 'Inter, sans-serif', whiteSpace: 'nowrap', flexShrink: 0 }}>
                    {fila.accion}
                  </span>
                )}
                {fila.tipo !== 'imagen' && fila.tipo !== 'transicion' && (
                <input
                  value={fila.concepto || ''}
                  onChange={(e) => { setFilasMontaje(prev => prev.map((f) => f.id === fila.id ? { ...f, concepto: e.target.value } : f)); }}
                  placeholder="Escribe nombre o concepto..."
                  style={{ background: '#0f172a', border: '1px solid #334155', borderRadius: '6px', padding: '0.25rem 0.5rem', color: '#e2e8f0', fontSize: '0.7rem', fontWeight: 700, fontFamily: 'Inter, sans-serif', outline: 'none', width: '180px' }}
                />
                )}
                {fila.tipo === 'transicion' && (
                  <span style={{ color: '#000000', fontWeight: 800, fontSize: '0.85rem', fontFamily: 'Inter, sans-serif', whiteSpace: 'nowrap' }}>{fila.concepto || 'Transición'}</span>
                )}
                {fila.imagenUrl ? (
                  <img src={fila.imagenUrl} alt={`Imagen ${i + 1}`} draggable={false} style={{ width: '80px', borderRadius: '4px', border: '1px solid #334155', flexShrink: 0 }} />
                ) : fila.videoUrl ? (
                  <video src={fila.videoUrl} muted controls playsInline style={{ width: '200px', borderRadius: '6px', background: '#000000', flexShrink: 0 }} />
                ) : null}
                {fila.inicio != null && fila.fin != null && (
                  <button
                    onClick={() => {
                      setFilaSelMontaje(fila.id);
                      reproducirFilaMontaje(fila);
                    }}
                    title="Ver fragmento entre inicio y fin"
                    style={{ background: '#16a34a', border: 'none', borderRadius: '6px', color: '#ffffff', fontWeight: 900, fontSize: '0.8rem', width: '28px', height: '24px', cursor: 'pointer', lineHeight: 1, flexShrink: 0 }}
                  >▶</button>
                )}
                {fila.tipo !== 'imagen' && fila.tipo !== 'transicion' && (
                <button
                  onClick={() => {
                    const v = previewVideoRef.current;
                    if (!v || !v.videoWidth) { setAviso('Abre primero el fragmento con el botón play'); return; }
                    const c = document.createElement('canvas');
                    c.width = v.videoWidth;
                    c.height = v.videoHeight;
                    c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
                    const nueva = { id: Date.now(), dataUrl: c.toDataURL('image/png'), tiempo: v.currentTime };
                    setFiguras([]);
                    setFiguraSeleccionada(null);
                    setCapturaSeleccionada(nueva);
                    setCapturaGuardada(null);
                    setImgDim(null);
                    setHoja('Edición');
                  }}
                  title="Enviar instantánea a Edición"
                  style={{ background: '#0ea5e9', border: 'none', borderRadius: '6px', color: '#ffffff', fontWeight: 900, fontSize: '0.8rem', width: '28px', height: '24px', cursor: 'pointer', lineHeight: 1, flexShrink: 0 }}
                >📷</button>
                )}
                <button
                  onClick={() => {
                    if (fila.videoUrl && fila.videoUrl.startsWith('blob:')) { try { URL.revokeObjectURL(fila.videoUrl); } catch (_) {} }
                    setFilasMontaje(prev => prev.filter((f) => f.id !== fila.id));
                  }}
                  title="Eliminar línea"
                  style={{ background: '#dc2626', border: 'none', borderRadius: '6px', color: '#ffffff', fontWeight: 900, fontSize: '0.8rem', width: '24px', height: '24px', cursor: 'pointer', lineHeight: 1, flexShrink: 0, marginLeft: 'auto' }}
                >×</button>
              </div>
            )))}
          {lineaArrastre !== null && (
            <div
              onDragOver={(e) => { e.preventDefault(); }}
              onDrop={() => {
                lineaArrastrandoRef.current = false;
                if (lineaArrastre === null) return;
                const idMovida = filasMontaje[lineaArrastre] ? filasMontaje[lineaArrastre].id : null;
                setFilasMontaje(prev => {
                  const copy = [...prev];
                  const [moved] = copy.splice(lineaArrastre, 1);
                  copy.push(moved);
                  return copy;
                });
                if (idMovida != null) setLineasSelMontaje(prev => { const c = { ...prev }; delete c[idMovida]; return c; });
                setLineaArrastre(null);
              }}
              title="Soltar aquí para poner al final"
              style={{ marginTop: '0.6rem', minHeight: '44px', border: '1px dashed #38bdf8', borderRadius: '8px' }}
            ></div>
          )}
          </div>
          {previewMontaje && (
            <div
              onPointerDown={(e) => {
                // Arrastrar desde cualquier parte del panel. setPointerCapture
                // manda todos los eventos al panel aunque el puntero pase por
                // encima del vídeo o de los controles nativos.
                if (e.target.closest('button,input')) return;
                if (e.target.closest('[data-resize]')) return;
                const panel = e.currentTarget;
                const rect = panel.getBoundingClientRect();
                const offX = e.clientX - rect.left;
                const offY = e.clientY - rect.top;
                const iniX = e.clientX;
                const iniY = e.clientY;
                let arrastrando = false;
                let ultimo = { x: previewPos.x, y: previewPos.y };
                panel.setPointerCapture(e.pointerId);
                const onMove = (ev) => {
                  if (!arrastrando) {
                    if (Math.abs(ev.clientX - iniX) < 4 && Math.abs(ev.clientY - iniY) < 4) return;
                    arrastrando = true;
                  }
                  ev.preventDefault();
                  const nx = Math.max(0, Math.min(window.innerWidth - 80, window.innerWidth - (ev.clientX - offX) - rect.width));
                  const ny = Math.max(0, Math.min(window.innerHeight - 40, ev.clientY - offY));
                  ultimo = { x: nx, y: ny };
                  setPreviewPos(ultimo);
                };
                const onUp = () => {
                  panel.removeEventListener('pointermove', onMove);
                  panel.removeEventListener('pointerup', onUp);
                  try { panel.releasePointerCapture(e.pointerId); } catch (_) {}
                  if (arrastrando) { try { localStorage.setItem('preview_pos_montaje', JSON.stringify(ultimo)); } catch (_) {} }
                };
                panel.addEventListener('pointermove', onMove);
                panel.addEventListener('pointerup', onUp);
              }}
              style={{ width: previewAncho, background: '#0f172a', border: '1px solid #334155', borderRadius: '12px', padding: '1rem', boxSizing: 'border-box', overflow: 'hidden', position: 'fixed', zIndex: 90, top: previewPos.y != null ? previewPos.y : '1rem', right: previewPos.x != null ? previewPos.x : '1rem', boxShadow: '0 8px 30px rgba(0,0,0,0.5)', cursor: 'move', touchAction: 'none' }}
            >
              <div
                style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '0.5rem', marginBottom: '0.6rem', minHeight: '26px', userSelect: 'none' }}
              >
                  {fasePreview === 'anim' && (
                  <span style={{ background: '#8b5cf6', color: '#ffffff', fontWeight: 800, fontSize: '0.7rem', padding: '0.2rem 0.6rem', borderRadius: '6px', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Animación</span>
                )}
                <button onClick={() => { try { localStorage.removeItem('preview_anim'); } catch (_) {} limpiarTimerAnim(); setPreviewMontaje(null); }} title="Cerrar" style={{ background: '#dc2626', border: 'none', borderRadius: '6px', color: '#ffffff', fontWeight: 900, fontSize: '0.8rem', width: '26px', height: '26px', cursor: 'pointer', lineHeight: 1 }}>×</button>
              </div>
              <div id="preview-video-wrap">
              <div style={{ position: 'relative' }}>
              <video
                ref={previewVideoRef}
                src={fasePreview === 'anim' && animActualRef.current ? animActualRef.current.src : previewMontaje.src}
                muted
                controls
                playsInline
                style={{ width: '100%', borderRadius: '8px', background: '#000000', display: 'block' }}
                onLoadedMetadata={(e) => { const v = e.currentTarget; const anim = (fasePreview === 'anim' && animActualRef.current) ? animActualRef.current : null; const seekTo = retomarEnRef.current ?? (anim ? 0 : Math.max(0, previewMontaje.inicio)); retomarEnRef.current = null; try { v.currentTime = seekTo; } catch (_) {} setPreviewT(seekTo); setPreviewDur(v.duration || 0); prevTPreviewRef.current = seekTo; if (deseaPlayPreviewRef.current) { deseaPlayPreviewRef.current = false; v.play().catch(() => {}); } }}
                onTimeUpdate={(e) => { const v = e.currentTarget; setPreviewT(v.currentTime); if (fasePreview === 'anim') { const aa = animActualRef.current; prevTPreviewRef.current = ((aa && aa.en) ?? 0) + 0.1; return; } const prev = prevTPreviewRef.current ?? v.currentTime; prevTPreviewRef.current = v.currentTime; const cand = (previewMontaje.anims || []).find(a => a && a.src && !animMostradasRef.current.has(String(a.id ?? a.src)) && prev <= a.en && v.currentTime >= a.en); if (cand) { animMostradasRef.current.add(String(cand.id ?? cand.src)); animActualRef.current = cand; deseaPlayPreviewRef.current = true; setFasePreview('anim'); if (!animTimerRef.current) { const ms = Math.max(1500, ((cand.dur || 4) * 1000) + 800); animTimerRef.current = setTimeout(() => { animTimerRef.current = null; const a2 = animActualRef.current; retomarEnRef.current = ((a2 && a2.en) ?? 0) + 0.1; deseaPlayPreviewRef.current = true; setFasePreview('base'); }, ms); } return; } if (v.currentTime >= previewMontaje.fin) v.pause(); }}
                onEnded={() => { const a = animActualRef.current; if (fasePreview === 'anim' && a) { limpiarTimerAnim(); retomarEnRef.current = (a.en ?? 0) + 0.1; deseaPlayPreviewRef.current = true; setFasePreview('base'); } }}
                onPlay={() => setPreviewPlaying(true)}
                onPause={() => setPreviewPlaying(false)}
              />
              {!!previewMontaje.concepto && (
                <div style={{ position: 'absolute', top: 0, left: 0, right: 0, display: 'flex', justifyContent: 'center', pointerEvents: 'none' }}>
                  <span style={{ background: 'rgba(0,0,0,0.65)', color: '#ffffff', fontWeight: 800, fontSize: '1rem', fontFamily: 'Inter, sans-serif', padding: '0.25rem 0.9rem', borderRadius: '0 0 8px 8px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: '90%' }}>{previewMontaje.concepto}</span>
                </div>
              )}
              </div>
              <div className="barra-preview" style={{ display: 'flex', justifyContent: 'center', gap: '2rem', alignItems: 'center', marginTop: '0.5rem' }}>
                <button
                  onClick={() => { const el = document.getElementById('preview-video-wrap'); if (!el) return; if (!document.fullscreenElement) { el.requestFullscreen?.() || el.webkitRequestFullscreen?.(); } else { document.exitFullscreen?.() || document.webkitExitFullscreen?.(); } }}
                  title="Pantalla completa"
                  style={{ background: '#334155', border: 'none', borderRadius: '12px', padding: '0.7rem 1.2rem', fontFamily: 'Inter, sans-serif', fontWeight: 800, fontSize: '0.85rem', color: '#ffffff', cursor: 'pointer', flexShrink: 0 }}
                >
                  FULL
                </button>
                <button
                  onClick={() => {
                    // Ajustar el periodo seleccionado de la fila activa (±5 s).
                    // Si no hay periodo seleccionado, solo mueve el vídeo.
                    const v = previewVideoRef.current;
                    if (!selPeriodoMontaje) { if (v) { try { v.currentTime = Math.max(0, v.currentTime - 1); } catch (_) {} } return; }
                    const sep = selPeriodoMontaje.lastIndexOf('-');
                    const filaId = Number(selPeriodoMontaje.slice(0, sep));
                    const esIni = selPeriodoMontaje.slice(sep + 1) === 'ini';
                    const fila = filasMontaje.find(f => f.id === filaId);
                    if (!fila || fila.inicio == null || fila.fin == null) return;
                    if (esIni) {
                      const nuevo = Math.max(0, fila.inicio - 1);
                      const dur = fila.fin - nuevo;
                      const oldKey = String(fila.inicio);
                      const cortesIdx = cortes.indexOf(fila.inicio);
                      if (cortesIdx !== -1) { setCortes(prev => prev.map((c, idx) => idx === cortesIdx ? nuevo : c)); setDuracionCortes(prev => { const c = { ...prev }; delete c[oldKey]; c[String(nuevo)] = dur; return c; }); setNombreCortes(prev => { const c = { ...prev }; if (oldKey in c) { c[String(nuevo)] = c[oldKey]; delete c[oldKey]; } return c; }); setAccionCortes(prev => { const c = { ...prev }; if (oldKey in c) { c[String(nuevo)] = c[oldKey]; delete c[oldKey]; } return c; }); setCortesEditados(prev => { const c = { ...prev }; if (oldKey in c) { c[String(nuevo)] = c[oldKey]; delete c[oldKey]; } return c; }); setFotoPorCorte(prev => { const c = { ...prev }; if (oldKey in c) { c[String(nuevo)] = c[oldKey]; delete c[oldKey]; } return c; }); }
                      setFilasMontaje(prev => prev.map(f => f.id !== fila.id ? f : { ...f, inicio: nuevo, duracion: dur }));
                      requestAnimationFrame(() => { const v2 = previewVideoRef.current; if (v2) { try { v2.currentTime = nuevo; } catch (_) {} } });
                    } else {
                      const dur = Math.max(1, (fila.duracion ?? (fila.fin - fila.inicio)) - 1);
                      const newFin = fila.inicio + dur;
                      setFilasMontaje(prev => prev.map(f => f.id !== fila.id ? f : { ...f, fin: newFin, duracion: dur }));
                      setDuracionCortes(prev => ({ ...prev, [String(fila.inicio)]: dur }));
                      requestAnimationFrame(() => { const v2 = previewVideoRef.current; if (v2) { try { v2.currentTime = newFin; } catch (_) {} } });
                    }
                  }}
                  title="Retroceder 1 segundo el periodo seleccionado"
                  style={{ background: '#0ea5e9', border: 'none', borderRadius: '12px', padding: '0.7rem 1.2rem', fontFamily: 'Inter, sans-serif', fontWeight: 800, fontSize: '0.85rem', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', cursor: 'pointer', flexShrink: 0 }}
                >
                  −1 SEG
                </button>
                <button
                  onClick={() => {
                    const v = previewVideoRef.current;
                    if (!selPeriodoMontaje) { if (v) { try { v.currentTime = Math.min(v.duration || Infinity, v.currentTime + 1); } catch (_) {} } return; }
                    const sep = selPeriodoMontaje.lastIndexOf('-');
                    const filaId = Number(selPeriodoMontaje.slice(0, sep));
                    const esIni = selPeriodoMontaje.slice(sep + 1) === 'ini';
                    const fila = filasMontaje.find(f => f.id === filaId);
                    if (!fila || fila.inicio == null || fila.fin == null) return;
                    if (esIni) {
                      const nuevo = fila.inicio + 1;
                      if (nuevo >= fila.fin) return;
                      const dur = fila.fin - nuevo;
                      const oldKey = String(fila.inicio);
                      const cortesIdx = cortes.indexOf(fila.inicio);
                      if (cortesIdx !== -1) { setCortes(prev => prev.map((c, idx) => idx === cortesIdx ? nuevo : c)); setDuracionCortes(prev => { const c = { ...prev }; delete c[oldKey]; c[String(nuevo)] = dur; return c; }); setNombreCortes(prev => { const c = { ...prev }; if (oldKey in c) { c[String(nuevo)] = c[oldKey]; delete c[oldKey]; } return c; }); setAccionCortes(prev => { const c = { ...prev }; if (oldKey in c) { c[String(nuevo)] = c[oldKey]; delete c[oldKey]; } return c; }); setCortesEditados(prev => { const c = { ...prev }; if (oldKey in c) { c[String(nuevo)] = c[oldKey]; delete c[oldKey]; } return c; }); setFotoPorCorte(prev => { const c = { ...prev }; if (oldKey in c) { c[String(nuevo)] = c[oldKey]; delete c[oldKey]; } return c; }); }
                      setFilasMontaje(prev => prev.map(f => f.id !== fila.id ? f : { ...f, inicio: nuevo, duracion: dur }));
                      requestAnimationFrame(() => { const v2 = previewVideoRef.current; if (v2) { try { v2.currentTime = nuevo; } catch (_) {} } });
                    } else {
                      const dur = (fila.duracion ?? (fila.fin - fila.inicio)) + 1;
                      const newFin = fila.inicio + dur;
                      setFilasMontaje(prev => prev.map(f => f.id !== fila.id ? f : { ...f, fin: newFin, duracion: dur }));
                      setDuracionCortes(prev => ({ ...prev, [String(fila.inicio)]: dur }));
                      requestAnimationFrame(() => { const v2 = previewVideoRef.current; if (v2) { try { v2.currentTime = newFin; } catch (_) {} } });
                    }
                  }}
                  title="Avanzar 1 segundo el periodo seleccionado"
                  style={{ background: '#0ea5e9', border: 'none', borderRadius: '12px', padding: '0.7rem 1.2rem', fontFamily: 'Inter, sans-serif', fontWeight: 800, fontSize: '0.85rem', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', cursor: 'pointer', flexShrink: 0 }}
                >
                  +1 SEG
                </button>
              </div>
              </div>
              <div
                onMouseDown={(e) => {
                  e.preventDefault();
                  const startX = e.clientX;
                  const startW = previewAncho;
                  const onMove = (ev) => { setPreviewAncho(Math.max(260, Math.min(window.innerWidth - 40, startW + (ev.clientX - startX)))); };
                  const onUp = () => { document.removeEventListener('mousemove', onMove); document.removeEventListener('mouseup', onUp); try { localStorage.setItem('preview_ancho_montaje', String(previewAncho)); } catch (_) {} };
                  document.addEventListener('mousemove', onMove);
                  document.addEventListener('mouseup', onUp);
                }}
                title="Arrastra para agrandar o reducir"
                data-resize="1"
                style={{ position: 'absolute', bottom: 0, right: 0, width: '22px', height: '22px', cursor: 'nwse-resize', display: 'flex', alignItems: 'flex-end', justifyContent: 'flex-end', padding: '3px', zIndex: 5 }}
              >
                <div style={{ width: 0, height: 0, borderLeft: '10px solid transparent', borderBottom: '10px solid #475569' }} />
              </div>
              <div
                onMouseDown={(e) => {
                  e.preventDefault();
                  const startX = e.clientX;
                  const startW = previewAncho;
                  // El panel se ancla por la derecha: arrastrar a la izquierda agranda.
                  const onMove = (ev) => { setPreviewAncho(Math.max(260, Math.min(window.innerWidth - 40, startW - (ev.clientX - startX)))); };
                  const onUp = () => { document.removeEventListener('mousemove', onMove); document.removeEventListener('mouseup', onUp); try { localStorage.setItem('preview_ancho_montaje', String(previewAncho)); } catch (_) {} };
                  document.addEventListener('mousemove', onMove);
                  document.addEventListener('mouseup', onUp);
                }}
                title="Arrastra para agrandar o reducir"
                data-resize="1"
                style={{ position: 'absolute', bottom: 0, left: 0, width: '22px', height: '22px', cursor: 'nesw-resize', display: 'flex', alignItems: 'flex-end', justifyContent: 'flex-start', padding: '3px', zIndex: 5 }}
              >
                <div style={{ width: 0, height: 0, borderRight: '10px solid transparent', borderBottom: '10px solid #475569' }} />
              </div>
              <div
                onMouseDown={(e) => {
                  e.preventDefault();
                  const startX = e.clientX;
                  const startW = previewAncho;
                  const onMove = (ev) => { setPreviewAncho(Math.max(260, Math.min(window.innerWidth - 40, startW + (ev.clientX - startX)))); };
                  const onUp = () => { document.removeEventListener('mousemove', onMove); document.removeEventListener('mouseup', onUp); try { localStorage.setItem('preview_ancho_montaje', String(previewAncho)); } catch (_) {} };
                  document.addEventListener('mousemove', onMove);
                  document.addEventListener('mouseup', onUp);
                }}
                title="Arrastra para agrandar o reducir"
                data-resize="1"
                style={{ position: 'absolute', top: 0, right: 0, width: '22px', height: '22px', cursor: 'nesw-resize', display: 'flex', alignItems: 'flex-start', justifyContent: 'flex-end', padding: '3px', zIndex: 5 }}
              >
                <div style={{ width: 0, height: 0, borderLeft: '10px solid transparent', borderTop: '10px solid #475569' }} />
              </div>
              <div
                onMouseDown={(e) => {
                  e.preventDefault();
                  const startX = e.clientX;
                  const startW = previewAncho;
                  const onMove = (ev) => { setPreviewAncho(Math.max(260, Math.min(window.innerWidth - 40, startW - (ev.clientX - startX)))); };
                  const onUp = () => { document.removeEventListener('mousemove', onMove); document.removeEventListener('mouseup', onUp); try { localStorage.setItem('preview_ancho_montaje', String(previewAncho)); } catch (_) {} };
                  document.addEventListener('mousemove', onMove);
                  document.addEventListener('mouseup', onUp);
                }}
                title="Arrastra para agrandar o reducir"
                data-resize="1"
                style={{ position: 'absolute', top: 0, left: 0, width: '22px', height: '22px', cursor: 'nwse-resize', display: 'flex', alignItems: 'flex-start', justifyContent: 'flex-start', padding: '3px', zIndex: 5 }}
              >
                <div style={{ width: 0, height: 0, borderRight: '10px solid transparent', borderTop: '10px solid #475569' }} />
              </div>
            </div>
          )}
          </div>
        </div>
      )}
      {quitandoAudio && (
        <div style={{ position: 'fixed', bottom: '1rem', right: '1rem', background: '#0f172a', border: '1px solid #38bdf8', borderRadius: '8px', padding: '0.6rem 1rem', color: '#e2e8f0', fontFamily: 'Inter, sans-serif', fontSize: '0.85rem', zIndex: 90, boxShadow: '0 8px 24px rgba(0,0,0,0.4)' }}>
          Quitando pista de audio…
        </div>
      )}
      {aviso && (
        <div style={{ position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, background: 'rgba(2,6,23,0.6)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 100 }}>
          <div style={{ background: '#0f172a', border: '1px solid #334155', borderRadius: '12px', padding: '1.4rem 1.8rem', maxWidth: '340px', textAlign: 'center', fontFamily: 'Inter, sans-serif' }}>
            <p style={{ margin: 0, fontWeight: 700, fontSize: '0.95rem', color: '#e2e8f0' }}>{aviso}</p>
            {exportando && (
              <button
                onClick={() => { cancelarVideoRef.current = true; }}
                style={{ marginTop: '1rem', marginRight: '0.6rem', background: '#dc2626', border: 'none', borderRadius: '8px', padding: '0.5rem 1.6rem', fontFamily: 'Inter, sans-serif', fontWeight: 800, fontSize: '0.85rem', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', cursor: 'pointer' }}
              >
                Cancelar
              </button>
            )}
            <button
              onClick={() => {
                if (abrirCarpetaAlOK) {
                  setAbrirCarpetaAlOK(false);
                  try { fetch('/abrir-carpeta'); } catch (e) { /* noop */ }
                }
                setAviso(null);
              }}
              style={{ marginTop: '1rem', background: '#16a34a', border: 'none', borderRadius: '8px', padding: '0.5rem 2rem', fontFamily: 'Inter, sans-serif', fontWeight: 800, fontSize: '0.85rem', color: '#ffffff', textTransform: 'uppercase', letterSpacing: '0.05em', cursor: 'pointer' }}
            >
              OK
            </button>
          </div>
        </div>
      )}
    </main>
  );
}

export default TratamientoApp;
