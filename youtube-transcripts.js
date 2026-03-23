#!/usr/bin/env node
/**
 * youtube-transcripts.js
 * Obtiene las transcripciones de todos los vídeos de un canal de YouTube
 * filtradas por rango de fechas.
 *
 * Uso:
 *   node youtube-transcripts.js --channel <channelId|@handle|url> [opciones]
 *
 * Opciones:
 *   --channel   ID, @handle o URL del canal de YouTube  (obligatorio)
 *   --from      Fecha de inicio en formato YYYY-MM-DD  (opcional)
 *   --to        Fecha de fin en formato YYYY-MM-DD     (opcional, por defecto hoy)
 *   --lang      Idioma preferido de la transcripción   (por defecto: es,en)
 *   --output    Ruta del fichero de salida JSON         (por defecto: transcripts.json)
 *   --txt       Exportar también un fichero .txt plano  (flag)
 *   --max       Número máximo de vídeos a procesar      (por defecto: 200)
 *
 * Variables de entorno (fichero .env):
 *   YOUTUBE_API_KEY  Clave de la YouTube Data API v3 (obligatoria)
 *
 * Ejemplos:
 *   node youtube-transcripts.js --channel UCqqyx9zaNka5TVR0wZcfMOA --from 2024-01-01 --to 2024-12-31
 *   node youtube-transcripts.js --channel @inmoduran --from 2025-01-01 --txt
 */

require('dotenv').config();
const { google } = require('googleapis');
const { YoutubeTranscript } = require('youtube-transcript');
const fs = require('fs');
const path = require('path');

// ── Utilidades ────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        args[key] = true; // flag sin valor
      } else {
        args[key] = next;
        i++;
      }
    }
  }
  return args;
}

function printUsage() {
  console.log(`
Uso: node youtube-transcripts.js --channel <id|@handle|url> [opciones]

  --channel  ID, @handle o URL del canal         (obligatorio)
  --from     Fecha inicio YYYY-MM-DD             (opcional)
  --to       Fecha fin   YYYY-MM-DD              (opcional, default: hoy)
  --lang     Idioma(s) separados por coma        (default: es,en)
  --output   Fichero JSON de salida              (default: transcripts.json)
  --txt      Exportar también fichero .txt
  --max      Máximo de vídeos a procesar         (default: 200)

Variable de entorno obligatoria:
  YOUTUBE_API_KEY  Clave de la YouTube Data API v3
  `);
}

/** Extrae el channelId de distintos formatos de entrada */
async function resolveChannelId(input, youtube) {
  // Ya es un ID de canal (empieza por UC y tiene 24 chars)
  if (/^UC[\w-]{22}$/.test(input)) return input;

  // URL con /channel/UCxxxxxxx
  const channelMatch = input.match(/youtube\.com\/channel\/(UC[\w-]{22})/);
  if (channelMatch) return channelMatch[1];

  // @handle o URL con /@handle o /c/handle o /user/handle
  let handle = input;
  const handleMatch = input.match(/youtube\.com\/@?([\w-]+)/);
  if (handleMatch) handle = handleMatch[1];
  if (handle.startsWith('@')) handle = handle.slice(1);

  // Buscar por nombre de usuario
  const searchResp = await youtube.search.list({
    part: ['snippet'],
    q: handle,
    type: ['channel'],
    maxResults: 1,
  });
  const items = searchResp.data.items || [];
  if (items.length === 0) throw new Error(`No se encontró el canal: ${input}`);
  return items[0].snippet.channelId;
}

/** Obtiene todos los vídeos del canal entre from y to usando paginación */
async function fetchVideos(youtube, channelId, fromDate, toDate, maxVideos) {
  const videos = [];
  let pageToken = undefined;

  // Obtener el playlist "uploads" del canal
  const chanResp = await youtube.channels.list({
    part: ['contentDetails'],
    id: [channelId],
  });
  const channel = chanResp.data.items?.[0];
  if (!channel) throw new Error('Canal no encontrado en la API.');
  const uploadsPlaylistId = channel.contentDetails.relatedPlaylists.uploads;

  console.log(`\nPlaylist de subidas: ${uploadsPlaylistId}`);
  console.log(`Filtrando desde ${fromDate || 'inicio'} hasta ${toDate}`);
  console.log('Obteniendo lista de vídeos...\n');

  let stopFetching = false;
  while (!stopFetching) {
    const resp = await youtube.playlistItems.list({
      part: ['snippet', 'contentDetails'],
      playlistId: uploadsPlaylistId,
      maxResults: 50,
      pageToken,
    });

    const items = resp.data.items || [];
    for (const item of items) {
      const publishedAt = item.contentDetails.videoPublishedAt || item.snippet.publishedAt;
      const pubDate = new Date(publishedAt);

      // Si el vídeo es anterior al fromDate dejamos de paginar (la playlist está en orden descendente)
      if (fromDate && pubDate < new Date(fromDate)) {
        stopFetching = true;
        break;
      }

      // Filtro superior: no incluir vídeos más recientes que toDate
      if (pubDate <= new Date(toDate + 'T23:59:59Z')) {
        videos.push({
          videoId: item.contentDetails.videoId,
          title: item.snippet.title,
          publishedAt,
          description: item.snippet.description,
          url: `https://www.youtube.com/watch?v=${item.contentDetails.videoId}`,
        });
      }

      if (videos.length >= maxVideos) {
        stopFetching = true;
        break;
      }
    }

    pageToken = resp.data.nextPageToken;
    if (!pageToken) stopFetching = true;
  }

  return videos;
}

/** Obtiene la transcripción de un vídeo intentando los idiomas preferidos */
async function fetchTranscript(videoId, langs) {
  for (const lang of langs) {
    try {
      const transcript = await YoutubeTranscript.fetchTranscript(videoId, { lang });
      return { lang, segments: transcript };
    } catch (_) {
      // Intentar siguiente idioma
    }
  }
  // Último intento sin especificar idioma (auto-generated)
  try {
    const transcript = await YoutubeTranscript.fetchTranscript(videoId);
    return { lang: 'auto', segments: transcript };
  } catch (err) {
    return null; // Sin transcripción disponible
  }
}

/** Combina los segmentos de transcripción en texto plano */
function segmentsToText(segments) {
  return segments.map((s) => s.text).join(' ').replace(/\s+/g, ' ').trim();
}

/** Formatea ms en mm:ss */
function formatOffset(offsetMs) {
  const totalSec = Math.floor(offsetMs / 1000);
  const min = Math.floor(totalSec / 60).toString().padStart(2, '0');
  const sec = (totalSec % 60).toString().padStart(2, '0');
  return `${min}:${sec}`;
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  const args = parseArgs(process.argv);

  if (!args.channel) {
    console.error('Error: --channel es obligatorio.\n');
    printUsage();
    process.exit(1);
  }

  const apiKey = process.env.YOUTUBE_API_KEY;
  if (!apiKey) {
    console.error('Error: La variable de entorno YOUTUBE_API_KEY no está definida.');
    console.error('Crea un fichero .env con YOUTUBE_API_KEY=tu_clave_aqui\n');
    process.exit(1);
  }

  const today = new Date().toISOString().slice(0, 10);
  const fromDate = args.from || null;
  const toDate = args.to || today;
  const langs = (args.lang || 'es,en').split(',').map((l) => l.trim());
  const outputFile = args.output || 'transcripts.json';
  const exportTxt = !!args.txt;
  const maxVideos = parseInt(args.max || '200', 10);

  // Validar fechas
  if (fromDate && !/^\d{4}-\d{2}-\d{2}$/.test(fromDate)) {
    console.error('Error: --from debe tener formato YYYY-MM-DD');
    process.exit(1);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(toDate)) {
    console.error('Error: --to debe tener formato YYYY-MM-DD');
    process.exit(1);
  }

  const youtube = google.youtube({ version: 'v3', auth: apiKey });

  console.log('=== YouTube Transcripts Fetcher ===');
  console.log(`Canal: ${args.channel}`);

  // Resolver channelId
  let channelId;
  try {
    channelId = await resolveChannelId(args.channel, youtube);
    console.log(`Channel ID: ${channelId}`);
  } catch (err) {
    console.error(`Error al resolver el canal: ${err.message}`);
    process.exit(1);
  }

  // Obtener vídeos
  let videos;
  try {
    videos = await fetchVideos(youtube, channelId, fromDate, toDate, maxVideos);
  } catch (err) {
    console.error(`Error al obtener vídeos: ${err.message}`);
    process.exit(1);
  }

  console.log(`Vídeos encontrados en el rango de fechas: ${videos.length}`);
  if (videos.length === 0) {
    console.log('No hay vídeos para el rango indicado. Saliendo.');
    process.exit(0);
  }

  // Obtener transcripciones
  const results = [];
  for (let i = 0; i < videos.length; i++) {
    const video = videos[i];
    process.stdout.write(`[${i + 1}/${videos.length}] ${video.title.slice(0, 60)}... `);

    const transcriptData = await fetchTranscript(video.videoId, langs);
    if (transcriptData) {
      const text = segmentsToText(transcriptData.segments);
      results.push({
        ...video,
        transcript: {
          lang: transcriptData.lang,
          text,
          segments: transcriptData.segments.map((s) => ({
            offset: formatOffset(s.offset),
            duration: Math.round(s.duration / 1000) + 's',
            text: s.text,
          })),
        },
      });
      console.log(`OK (${transcriptData.lang}, ${transcriptData.segments.length} segmentos)`);
    } else {
      results.push({ ...video, transcript: null });
      console.log('SIN TRANSCRIPCIÓN');
    }

    // Pequeña pausa para no saturar la API de transcripciones
    if (i < videos.length - 1) await new Promise((r) => setTimeout(r, 300));
  }

  // Guardar JSON
  const outputPath = path.resolve(outputFile);
  const output = {
    generatedAt: new Date().toISOString(),
    channelId,
    filter: { from: fromDate, to: toDate },
    totalVideos: results.length,
    withTranscript: results.filter((r) => r.transcript).length,
    withoutTranscript: results.filter((r) => !r.transcript).length,
    videos: results,
  };
  fs.writeFileSync(outputPath, JSON.stringify(output, null, 2), 'utf8');
  console.log(`\nResultados guardados en: ${outputPath}`);

  // Exportar TXT opcional
  if (exportTxt) {
    const txtPath = outputPath.replace(/\.json$/, '.txt');
    const lines = [];
    lines.push(`YouTube Transcripts — Canal: ${channelId}`);
    lines.push(`Generado: ${output.generatedAt}`);
    lines.push(`Filtro: ${fromDate || 'inicio'} → ${toDate}`);
    lines.push('='.repeat(80));
    for (const v of results) {
      lines.push('');
      lines.push(`TÍTULO: ${v.title}`);
      lines.push(`FECHA:  ${v.publishedAt}`);
      lines.push(`URL:    ${v.url}`);
      if (v.transcript) {
        lines.push(`IDIOMA: ${v.transcript.lang}`);
        lines.push('TRANSCRIPCIÓN:');
        lines.push(v.transcript.text);
      } else {
        lines.push('TRANSCRIPCIÓN: No disponible');
      }
      lines.push('-'.repeat(80));
    }
    fs.writeFileSync(txtPath, lines.join('\n'), 'utf8');
    console.log(`Texto plano guardado en: ${txtPath}`);
  }

  // Resumen final
  console.log('\n=== RESUMEN ===');
  console.log(`Total vídeos procesados : ${results.length}`);
  console.log(`Con transcripción       : ${output.withTranscript}`);
  console.log(`Sin transcripción       : ${output.withoutTranscript}`);
}

main().catch((err) => {
  console.error('\nError inesperado:', err.message);
  process.exit(1);
});
