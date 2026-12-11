import { useEffect, useRef, useState } from 'react';

// Algunos exports etiquetan como `audio/webm` notas que en realidad son MP4/AAC.
// Se corrige el MIME mirando la cabecera real antes de convertir a Blob.
const normalizarFuente = (src) => {
  if (typeof src !== 'string' || !src.startsWith('data:') || !src.includes(';base64,')) return src;
  const idx = src.indexOf(';base64,');
  const b64 = src.slice(idx + 8);
  try {
    const cab = atob(b64.slice(0, 64));
    const c = (i) => cab.charCodeAt(i);
    let mime = null;
    if (String.fromCharCode(c(4), c(5), c(6), c(7)) === 'ftyp') mime = 'audio/mp4';
    else if (c(0) === 0x1a && c(1) === 0x45 && c(2) === 0xdf && c(3) === 0xa3) mime = 'audio/webm';
    else if ((c(0) === 0x49 && c(1) === 0x44 && c(2) === 0x33) || (c(0) === 0xff && (c(1) & 0xe0) === 0xe0)) mime = 'audio/mpeg';
    if (mime) return 'data:' + mime + ';base64,' + b64;
  } catch (_) {}
  return src;
};

// Filas de notas con el mismo formato que los otros tipos de acción en CORTES.
// Cada nota: { numero, minuto, texto/nota, dataUrl/audio, tipo, ... }
export default function NotasVozPanel({ notas, onSeekMinuto, onAjustarMinuto, getMarcada, onClickNumero, onError, onCambiarTexto }) {
  const items = Array.isArray(notas) ? notas : [];
  const [sonando, setSonando] = useState(null); // clave de la nota que está sonando
  const reproductores = useRef({});
  const urls = useRef({});
  const claveDe = (n, ix) => String(n.numero ?? n.id ?? `nota-${ix}`);

  // Los data URL de audio se convierten a blob: URL. Chrome reproduce mucho
  // más fiablemente un blob (seekable) que un data: URL dentro de un <Audio>.
  useEffect(() => {
    let cancelado = false;
    const creados = [];
    (async () => {
      for (let ix = 0; ix < items.length; ix++) {
        const n = items[ix];
        const clave = claveDe(n, ix);
        const fuente = normalizarFuente(n.dataUrl || n.audio || null);
        if (!fuente || urls.current[clave]) continue;
        try {
          const r = await fetch(fuente);
          const b = await r.blob();
          const url = URL.createObjectURL(b);
          if (cancelado) { try { URL.revokeObjectURL(url); } catch (_) {} continue; }
          urls.current[clave] = url;
          creados.push(url);
        } catch (_) {}
      }
    })();
    return () => {
      cancelado = true;
      for (const u of creados) { try { URL.revokeObjectURL(u); } catch (_) {} }
      urls.current = {};
    };
  }, [notas]);

  if (!items.length) return null;

  const getAudio = (n, clave) => {
    const original = normalizarFuente(n.dataUrl || n.audio || null);
    if (!original) return null;
    const fuente = urls.current[clave] || original;
    let el = reproductores.current[clave];
    if (!el || fuentesCurrent(clave) !== fuente) {
      if (el) { try { el.pause(); } catch (_) {} }
      el = new Audio(fuente);
      el.preload = 'auto';
      el.addEventListener('play', () => setSonando(clave));
      el.addEventListener('pause', () => setSonando((s) => (s === clave ? null : s)));
      el.addEventListener('ended', () => setSonando((s) => (s === clave ? null : s)));
      el.addEventListener('error', () => {
        setSonando((s) => (s === clave ? null : s));
        if (onError) onError('No se pudo cargar el audio de la nota ' + (n.numero ?? clave));
      });
      reproductores.current[clave] = el;
      reproductores.current[clave + '__src'] = fuente;
    }
    return el;
  };

  const fuentesCurrent = (clave) => reproductores.current[clave + '__src'];

  const reproducir = (n, clave) => {
    const el = getAudio(n, clave);
    if (!el) return;
    Object.entries(reproductores.current).forEach(([k, otro]) => {
      if (!k.endsWith('__src') && k !== clave && otro) { try { otro.pause(); } catch (_) {} }
    });
    try { el.currentTime = 0; } catch (_) {}
    const p = el.play();
    if (p && typeof p.catch === 'function') {
      p.catch((e) => {
        setSonando((s) => (s === clave ? null : s));
        if (onError && e && e.name !== 'AbortError') {
          onError('No se pudo oír la nota ' + (n.numero ?? clave) + ': ' + (e.message || e.name));
        }
      });
    }
  };

  const irAlMinuto = (n) => {
    if (!onSeekMinuto) return;
    const t = (n.minuto != null && n.minuto !== '') ? n.minuto : ((n.inicio != null && n.inicio !== '') ? n.inicio : null);
    if (t != null) onSeekMinuto(t);
  };

  const toggle = (n, clave) => {
    const el = reproductores.current[clave];
    if (sonando === clave && el) {
      el.pause();
      try { el.currentTime = 0; } catch (_) {}
      setSonando(null);
    } else {
      reproducir(n, clave);
      // Al darle al play, el vídeo salta y se reproduce en el momento de la nota.
      irAlMinuto(n);
    }
  };

  const sinAudio = items.filter(n => !(n.dataUrl || n.audio)).length;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', width: '100%' }}>
      {sinAudio > 0 && (
        <div style={{ background: '#78350f', border: '1px solid #f59e0b', borderRadius: '6px', padding: '0.35rem 0.6rem', color: '#fde68a', fontSize: '0.72rem', fontFamily: 'Inter, sans-serif' }}>
          {sinAudio} nota(s) sin audio. Vuelve a importar el JSON de la base de datos para recuperarlas.
        </div>
      )}
      {items.map((n, ix) => {
        const texto = n.texto || n.nota || '';
        const audio = n.dataUrl || n.audio || null;
        const clave = claveDe(n, ix);
        const suena = sonando === clave;
        // En vez de «MIN mm:ss» se muestran el inicio y el final de la nota.
        const inicioTxt = n.inicio ?? n.minuto;
        const finTxt = n.fin;
        const rango = (inicioTxt != null && inicioTxt !== '')
          ? (finTxt != null && finTxt !== '' ? `${inicioTxt} — ${finTxt}` : String(inicioTxt))
          : '—';
        return (
          <div
            key={clave}
            onClick={() => {
              // La nota suena al pulsarla, tenga o no minuto asignado.
              if (audio) reproducir(n, clave);
              irAlMinuto(n);
            }}
            title={audio ? 'Pulsar para oír la nota de voz' + (n.minuto ? ' y saltar al vídeo en ese minuto' : '') : 'Esta nota no trae audio'}
            style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', background: '#1e293b', border: '1px solid #334155', borderRadius: '8px', padding: '0.45rem 0.6rem', cursor: 'pointer', flexWrap: 'nowrap', overflowX: 'auto', maxWidth: '100%' }}
          >
            <span
              onClick={(e) => {
                e.stopPropagation();
                if (audio) reproducir(n, clave);
                if (onClickNumero) onClickNumero(n);
              }}
              title={getMarcada && getMarcada(n) ? 'Pulsar para quitar el círculo azul y oír la nota' : (onClickNumero ? 'Pulsar para marcar la nota, pasarla a Montaje y oírla' : '')}
              style={{ width: '22px', height: '22px', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, cursor: 'pointer', borderRadius: '50%', fontWeight: 900, fontSize: '0.75rem', background: (getMarcada && getMarcada(n)) ? '#38bdf8' : 'transparent', color: (getMarcada && getMarcada(n)) ? '#0f172a' : '#e2e8f0' }}
            >{n.numero ?? '—'}</span>
            <button
              type="button"
              disabled={!audio}
              onClick={(e) => { e.stopPropagation(); if (audio) toggle(n, clave); }}
              title={!audio ? 'Esta nota no trae audio: vuelve a importar el JSON de la base de datos' : (suena ? 'Parar nota de voz' : 'Reproducir nota de voz')}
              style={{ background: !audio ? '#475569' : (suena ? '#dc2626' : '#16a34a'), border: 'none', borderRadius: '6px', color: '#ffffff', fontWeight: 900, fontSize: '0.75rem', height: '24px', width: '26px', cursor: audio ? 'pointer' : 'not-allowed', lineHeight: 1, flexShrink: 0, padding: 0, whiteSpace: 'nowrap', fontFamily: 'Inter, sans-serif', opacity: audio ? 1 : 0.7 }}
            >
              {!audio ? 'SIN AUDIO' : (suena ? '■' : '▶')}
            </button>
            <span style={{ color: '#ffffff', fontWeight: 700, fontSize: '0.75rem', fontFamily: 'var(--font-mono, monospace)', whiteSpace: 'nowrap', flexShrink: 0 }}>
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); if (audio) reproducir(n, clave); irAlMinuto(n); }}
                title="Ir al inicio de la nota y oírla"
                style={{ background: 'transparent', border: 'none', color: '#38bdf8', textDecoration: inicioTxt != null && inicioTxt !== '' ? 'underline' : 'none', cursor: inicioTxt != null && inicioTxt !== '' ? 'pointer' : 'default', padding: 0, font: 'inherit' }}
              >{rango}</button>
            </span>
            <input
              value={texto}
              readOnly={!onCambiarTexto}
              onClick={(e) => e.stopPropagation()}
              onFocus={(e) => { if (onCambiarTexto) e.target.select(); }}
              onChange={(e) => { if (onCambiarTexto) onCambiarTexto(n, e.target.value); }}
              placeholder="(sin texto)"
              title={texto || 'Escribe el texto de la nota'}
              style={{ flex: 1, minWidth: '50px', width: '50px', background: '#0f172a', border: '1px solid #334155', borderRadius: '6px', padding: '0.3rem 0.5rem', color: '#e2e8f0', fontSize: '0.75rem', fontFamily: 'Inter, sans-serif', outline: 'none' }}
            />
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.2rem', flexShrink: 0 }}>
              <button onClick={(e) => { e.stopPropagation(); if (onAjustarMinuto) onAjustarMinuto(n, -1); }} title="Retroceder 1s" style={{ background: '#f97316', color: '#fff', fontWeight: 900, fontSize: '0.7rem', border: 'none', borderRadius: '4px', width: '20px', height: '20px', cursor: 'pointer', lineHeight: 1 }}>-</button>
              <button onClick={(e) => { e.stopPropagation(); if (onAjustarMinuto) onAjustarMinuto(n, 1); }} title="Avanzar 1s" style={{ background: '#22c55e', color: '#fff', fontWeight: 900, fontSize: '0.7rem', border: 'none', borderRadius: '4px', width: '20px', height: '20px', cursor: 'pointer', lineHeight: 1 }}>+</button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
