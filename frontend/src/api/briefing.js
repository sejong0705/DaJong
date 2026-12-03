// 브리핑 데이터 조회
//
// 백엔드: get_briefing Lambda (함수 URL)
//   GET {API}                 오늘 방송 (없으면 가장 최근 방송)
//   GET {API}?date=YYYY-MM-DD → { meta, script }   (없으면 404)
//   GET {API}?list=1          → { items: [{ date, date_label, title, duration, segmentCount }] }
//
// .env 의 VITE_API_BASE_URL 이 비어 있으면 src/api/mock.js 의 목업(같은 형태)을 써요.
//
// 백엔드 응답(script.json)을 화면에서 쓰는 형태로 바꿔서 돌려줍니다.
//   briefing : { date, title, duration, weather, weatherSummary, headlines[{time, category, title}], categories, timeline }
//   script   : { date, segments[{ start, category, title, text, points, background, why, sources }] }
// 음성: 방송 mp3 가 있으면 mp3 를 재생하고(briefing.audio), 없으면 브라우저 speechSynthesis 가
//       timeline 의 문장들을 읽어요 (PlayerContext 참고).

import { mockGet, mockList } from './mock'
import { getCachedUser } from './user'

const API_BASE = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '')

export const isMock = !API_BASE

/** 사용자 지역 key. 지역 선택 기능이 생기면 여기만 바꾸면 돼요 */
export const DEFAULT_REGION = 'seoul'

/** 한국어 TTS 대략적인 읽기 속도 (글자/초). 백엔드 duration_estimate 와 같은 기준 */
const CHARS_PER_SEC = 7

async function getJson(url, init) {
  const res = await fetch(url, init)
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`요청 실패 (${res.status})`)
  return res.json()
}

// ---------------------------------------------------------------- 원본 조회 (날짜별 캐시)
const rawCache = new Map()

/** { meta, script } 또는 null. 같은 날짜는 한 번만 요청 (fresh: 캐시를 무시하고 새로 받기) */
function fetchRaw(date, fresh = false) {
  if (fresh) rawCache.delete(date)
  if (!rawCache.has(date)) {
    const p = isMock ? mockGet(date) : getJson(`${API_BASE}/?date=${date}`, fresh ? { cache: 'no-store' } : undefined)
    rawCache.set(date, p.catch((e) => {
      rawCache.delete(date) // 실패한 요청은 다음에 다시 시도
      throw e
    }))
  }
  return rawCache.get(date)
}

let listCache = null
function fetchList() {
  if (!listCache) {
    listCache = (isMock ? mockList() : getJson(`${API_BASE}/?list=1`).then((d) => d?.items ?? [])).catch((e) => {
      listCache = null
      throw e
    })
  }
  return listCache
}

// ---------------------------------------------------------------- 대본 → 타임라인
// mp3 가 없으니 글자 수로 '가상 재생 시간'을 만들어요.
// 챕터 · 진행바 · 대본 하이라이트가 모두 이 시간을 기준으로 움직입니다.

function splitSentences(text = '') {
  return text
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

/**
 * 오프닝 멘트. 대본은 모두에게 하나라서 인사의 이름 자리가 {nickname} 으로 비어 있어요.
 *   greeting: "안녕하세요, {nickname}님. 2026년 10월 17일 금요일입니다."  + body: 본문
 * 로그인한 닉네임을 넣어 "안녕하세요, 세종님. …" 으로 만들어요.
 * greeting 이 없는 예전 방송이거나 닉네임이 없으면 공용 speech 를 그대로 써요.
 */
function openingText(opening = {}) {
  const nickname = getCachedUser()?.nickname
  if (!opening.greeting || !nickname) return opening.speech
  return `${opening.greeting.replaceAll('{nickname}', nickname)} ${opening.body ?? ''}`.trim()
}

/**
 * script.json → 재생 순서대로 나눈 파트 목록
 * parts: [{ key, category, title, start, end, sentences: [{ text, start, end }], segment? }]
 */
export function buildTimeline(script, region = DEFAULT_REGION) {
  const weather = script.weather?.[region] ?? Object.values(script.weather ?? {})[0]
  const raw = [
    { key: 'opening', category: '오프닝', title: '오프닝', text: openingText(script.opening) },
    weather && { key: 'weather', category: '날씨', title: weather.summary || `${weather.name} 날씨`, text: weather.speech },
    ...(script.segments ?? []).map((s) => ({ key: s.id, category: s.category, title: s.headline, text: s.speech, segment: s })),
    { key: 'closing', category: '클로징', title: '클로징', text: script.closing?.speech },
  ].filter((p) => p && p.text)

  let t = 0
  const parts = raw.map((p) => {
    const start = t
    const sentences = splitSentences(p.text).map((text) => {
      const s = { text, start: t, end: t + text.length / CHARS_PER_SEC }
      t = s.end
      return s
    })
    return { ...p, start, end: t, sentences }
  })
  return { parts, total: t }
}

/**
 * 글자 수로 추정한 타임라인을 실제 mp3 시간에 맞춰요.
 * - TTS 단계가 남긴 챕터(파트별 실제 시작 시간)가 있으면 파트마다 그 구간에 맞추고
 * - 없으면(직접 올린 mp3 등) 전체 길이 비율로 늘리거나 줄여요.
 * 파트 안의 문장 시간은 같은 비율로 맞춰요.
 */
function alignToAudio(timeline, audio) {
  const total = audio?.duration
  if (!total) return timeline
  const starts = new Map((audio.chapters ?? []).map((c) => [c.key, c.start]))
  const exact = timeline.parts.every((p) => starts.has(p.key))
  const ratio = total / (timeline.total || 1)

  const parts = timeline.parts.map((p, i) => {
    const next = timeline.parts[i + 1]
    const start = exact ? starts.get(p.key) : p.start * ratio
    const end = exact ? (next ? starts.get(next.key) : total) : p.end * ratio
    const k = p.end > p.start ? (end - start) / (p.end - p.start) : 0
    const sentences = p.sentences.map((s) => ({
      ...s,
      start: start + (s.start - p.start) * k,
      end: start + (s.end - p.start) * k,
    }))
    return { ...p, start, end, sentences }
  })
  return { parts, total }
}

/**
 * mp3 길이를 서버가 몰랐을 때(직접 올린 mp3 등), 플레이어가 실제 길이를 읽은 뒤 다시 맞춰요.
 */
export function fitBriefingToDuration(briefing, duration) {
  const timeline = alignToAudio(briefing.timeline, { duration })
  return {
    ...briefing,
    duration: Math.round(duration),
    headlines: headlinesOf(timeline),
    timeline,
    audio: briefing.audio && { ...briefing.audio, duration },
  }
}

// ---------------------------------------------------------------- 화면용 형태로 변환
function headlinesOf(timeline) {
  return timeline.parts
    .filter((p) => p.key === 'weather' || p.segment)
    .map((p) => ({ time: p.start, category: p.category, title: p.title }))
}

function toBriefing(meta, script) {
  const region = script.weather?.[DEFAULT_REGION] ? DEFAULT_REGION : Object.keys(script.weather ?? {})[0]
  const w = script.weather?.[region]
  // get_briefing 이 mp3 임시 주소(url)를 붙여줘요. 지역 mp3 가 없으면 아무 지역이나
  const a = script.audio?.[region] ?? Object.values(script.audio ?? {})[0]
  const audio = a?.url ? { url: a.url, duration: a.duration ?? null, chapters: a.chapters ?? [] } : null
  const timeline = alignToAudio(buildTimeline(script, region), audio)
  const news = timeline.parts.filter((p) => p.segment)
  return {
    date: script.date,
    title: script.title ?? meta?.title,
    duration: Math.round(timeline.total),
    weather: w && { region: w.name, sky: w.summary, min: w.temp_min, max: w.temp_max, rainProb: w.pop },
    weatherSummary: w?.outfit ?? '',
    headlines: headlinesOf(timeline),
    categories: [...new Set(news.map((p) => p.category).filter((c) => c !== '오늘의 톱뉴스'))],
    timeline, // PlayerContext 가 읽어요
    audio, // { url, duration, chapters } 또는 null (null 이면 브라우저 음성으로 읽어요)
  }
}

function toScript(script, timeline) {
  return {
    date: script.date,
    segments: timeline.parts.map((p) => ({
      start: p.start,
      category: p.category,
      title: p.title,
      // 뉴스는 핵심 요약(points), 나머지는 읽는 문장 그대로
      text: p.segment ? '' : p.text,
      points: p.segment?.points ?? [],
      background: p.segment?.background ?? '',
      why: p.segment?.why_it_matters ?? '',
      sources: p.segment?.sources ?? [],
    })),
  }
}

// ---------------------------------------------------------------- 페이지에서 쓰는 함수 (기존 이름 유지)
export async function getBriefing(date) {
  const raw = await fetchRaw(date)
  return raw ? toBriefing(raw.meta, raw.script) : null
}

/** mp3 임시 주소가 만료됐을 때: 브라우저 · 앱 캐시를 건너뛰고 새 주소로 다시 받기 */
export async function refreshBriefing(date) {
  const raw = await fetchRaw(date, true)
  return raw ? toBriefing(raw.meta, raw.script) : null
}

/** 해당 월(YYYY-MM)의 방송 목록. 목록 API 는 전체를 한 번 받아서 월별로 나눠요 */
export async function listBriefings(month) {
  const items = await fetchList()
  return items
    .filter((b) => b.date.startsWith(month))
    .map((b) => ({ date: b.date, title: b.title, duration: b.duration, categories: [] }))
}

export async function getScript(date) {
  const raw = await fetchRaw(date)
  if (!raw) return null
  const briefing = toBriefing(raw.meta, raw.script)
  return toScript(raw.script, briefing.timeline)
}