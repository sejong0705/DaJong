import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { fitBriefingToDuration, getBriefing } from '../api/briefing'
import { createAudioAnalyser } from '../utils/audioAnalyser'

/**
 * 앱 전체에서 하나의 플레이어를 공유해요.
 * 홈 → 대본 → 방송 화면으로 이동해도 재생이 끊기지 않습니다.
 *
 * 재생 방식은 두 가지예요.
 *   1) mp3 (briefing.audio.url 이 있을 때)
 *      - <audio> 로 S3 mp3 를 재생하고, AnalyserNode 로 실제 목소리 크기를 읽어 orb 를 움직여요.
 *      - 볼륨을 읽으려면 S3 버킷에 CORS 설정이 필요해요. CORS 가 없으면 자동으로 일반 재생으로 바꾸고
 *        orb 는 가짜 파형으로 움직여요 (소리는 정상).
 *   2) 브라우저 음성 합성 (mp3 가 없는 예전 방송 · 목업)
 *      - briefing.timeline 의 문장을 하나씩 읽어요. 문장마다 추정한 시작/끝 시간이 있어서
 *        진행바 · 챕터 · 15초 이동을 그대로 쓸 수 있어요.
 *      - 문장 단위로 끊어 읽는 이유: 긴 문장을 한 번에 넣으면 크롬에서 중간에 멈추는 문제가 있어요.
 *      - 일시정지는 '현재 문장 처음부터 다시 읽기' 방식이에요 (speechSynthesis.pause 는 브라우저마다 불안정).
 */
const PlayerContext = createContext(null)

const RATES = [1, 1.25, 1.5, 0.8]
const synth = typeof window !== 'undefined' ? window.speechSynthesis : null

/** 한국어 목소리 고르기: 온라인(자연스러운) 목소리 → 설치된 목소리 순 */
function pickVoice() {
  const ko = (synth?.getVoices() ?? []).filter((v) => v.lang?.toLowerCase().startsWith('ko'))
  return (
    ko.find((v) => /Online|Natural/i.test(v.name)) ?? // 엣지: 선히, 인준 등
    ko.find((v) => /Google/i.test(v.name)) ?? // 크롬: Google 한국의
    ko[0] ?? // 그 외: 설치된 목소리 (Heami 등)
    null
  )
}

/** 시간(초)에 해당하는 문장 번호 */
function indexAt(sentences, t) {
  let i = 0
  while (i + 1 < sentences.length && sentences[i + 1].start <= t) i++
  return i
}

/** 실제 볼륨을 읽을 수 없을 때 orb 용 가짜 파형 (0~1) */
function fakeLevel() {
  const t = performance.now() / 1000
  const v = 0.55 + 0.2 * Math.sin(t * 7) + 0.12 * Math.sin(t * 13.3 + 1) + (Math.random() - 0.5) * 0.12
  return Math.min(1, Math.max(0, v))
}

export function PlayerProvider({ children }) {
  const [briefing, setBriefing] = useState(null)
  const [isPlaying, setIsPlaying] = useState(false)
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDurationState] = useState(0)
  const [rate, setRateState] = useState(1)
  const [error, setError] = useState(null)

  // 화면에서 load() → seek() → play() 를 연달아 부르는 경우가 있어서, 최신 값은 ref 로 들고 있어요
  const briefingRef = useRef(null)
  const timeRef = useRef(0)
  const durationRef = useRef(0)
  const rateRef = useRef(1)
  const playingRef = useRef(false)
  const modeRef = useRef('speech') // 'audio' | 'speech'

  // mp3
  const audioRef = useRef(null) // <audio> (앱 전체에서 하나)
  const analyserRef = useRef(null)
  const corsRef = useRef(true) // false 가 되면 CORS 없이 재생 (볼륨은 못 읽음)

  // 브라우저 음성
  const sentencesRef = useRef([])
  const sessionRef = useRef(0) // 취소된 문장의 onend 를 무시하기 위한 번호
  const speakingRef = useRef(false) // 지금 소리가 나는 중인지
  const clockRef = useRef(null) // { base, at, end } 현재 문장의 시작 시간 · 시작 시각 · 끝 시간

  const setTime = useCallback((t) => {
    timeRef.current = t
    setCurrentTime(t)
  }, [])

  const setDuration = useCallback((d) => {
    durationRef.current = d
    setDurationState(d)
  }, [])

  const stopPlaying = useCallback(() => {
    playingRef.current = false
    setIsPlaying(false)
  }, [])

  // ================================================================ mp3

  /** <audio> 만들기. CORS 가 막히면 crossOrigin 없이 새로 만들어요 (한 번 연결한 요소는 되돌릴 수 없어서) */
  const ensureAudio = useCallback(() => {
    if (audioRef.current) return audioRef.current
    const a = new Audio()
    a.preload = 'auto'
    if (corsRef.current) a.crossOrigin = 'anonymous'

    a.addEventListener('loadedmetadata', () => {
      if (a !== audioRef.current || !Number.isFinite(a.duration)) return
      setDuration(a.duration)
      // 서버가 길이를 몰랐던 mp3 면 목차 · 진행바를 실제 길이에 맞춰요
      const b = briefingRef.current
      if (b?.audio && !b.audio.duration) {
        const fitted = fitBriefingToDuration(b, a.duration)
        briefingRef.current = fitted
        setBriefing(fitted)
      }
    })
    a.addEventListener('ended', () => {
      if (a !== audioRef.current) return
      stopPlaying()
      setTime(durationRef.current)
    })
    a.addEventListener('error', () => {
      if (a !== audioRef.current || !a.getAttribute('src')) return
      if (corsRef.current) {
        // 대부분 S3 CORS 설정이 없어서예요 → CORS 없이 다시 불러오기 (소리는 나지만 볼륨은 못 읽음)
        console.warn('[mp3] CORS 로 불러오지 못해 일반 재생으로 바꿔요. orb 는 가짜 파형으로 움직여요.')
        corsRef.current = false
        const src = a.src
        const wasPlaying = playingRef.current
        a.removeAttribute('src')
        audioRef.current = null
        analyserRef.current = null
        const b2 = ensureAudio()
        b2.src = src
        b2.playbackRate = rateRef.current
        b2.currentTime = timeRef.current
        if (wasPlaying) b2.play().catch(() => stopPlaying())
        return
      }
      console.warn('[mp3] 불러오기 실패', a.error)
      stopPlaying()
      setError('음성을 불러오지 못했어요. 잠시 후 다시 시도해 주세요.')
    })

    audioRef.current = a
    return a
  }, [setDuration, setTime, stopPlaying])

  // ================================================================ 브라우저 음성

  const stopSpeech = useCallback(() => {
    sessionRef.current++
    speakingRef.current = false
    clockRef.current = null
    synth?.cancel()
  }, [])

  /** i 번째 문장부터 끝까지 이어서 읽기 */
  const speakFrom = useCallback(
    (i) => {
      stopSpeech()
      const list = sentencesRef.current
      if (i >= list.length) {
        // 끝까지 다 읽음
        stopPlaying()
        setTime(briefingRef.current?.timeline.total ?? 0)
        return
      }
      const s = list[i]
      const session = sessionRef.current
      setTime(s.start)
      clockRef.current = { base: s.start, at: performance.now(), end: s.end }

      const u = new SpeechSynthesisUtterance(s.text)
      u.lang = 'ko-KR'
      u.rate = rateRef.current
      const voice = pickVoice()
      if (voice) u.voice = voice
      u.onstart = () => {
        if (session !== sessionRef.current) return
        speakingRef.current = true
        clockRef.current = { base: s.start, at: performance.now(), end: s.end }
      }
      u.onend = () => {
        if (session !== sessionRef.current) return
        speakingRef.current = false
        speakFrom(i + 1)
      }
      u.onerror = (e) => {
        if (session !== sessionRef.current || e.error === 'interrupted' || e.error === 'canceled') return
        console.warn('[TTS 에러]', e.error, '| 목소리:', u.voice?.name, '| 문장:', s.text)
        speakingRef.current = false
        stopPlaying()
        setError(e.error === 'not-allowed' ? '재생 버튼을 한 번 더 눌러 주세요.' : '음성을 재생하지 못했어요.')
      }
      // cancel() 직후 바로 speak() 하면 일부 브라우저에서 무시돼서 한 박자 쉬어요
      setTimeout(() => session === sessionRef.current && synth.speak(u), 0)
    },
    [setTime, stopSpeech, stopPlaying],
  )

  // ================================================================ 공통

  // 재생 중에는 0.2초마다 시간을 갱신해서 진행바가 부드럽게 움직이게 해요
  useEffect(() => {
    if (!isPlaying) return
    const id = setInterval(() => {
      if (modeRef.current === 'audio') {
        const a = audioRef.current
        if (a) setTime(a.currentTime)
        return
      }
      const c = clockRef.current
      if (!c || !speakingRef.current) return
      setTime(Math.min(c.end, c.base + ((performance.now() - c.at) / 1000) * rateRef.current))
    }, 200)
    return () => clearInterval(id)
  }, [isPlaying, setTime])

  // 페이지를 떠나면 읽던 음성도 멈춤
  useEffect(() => {
    const stop = () => synth?.cancel()
    window.addEventListener('beforeunload', stop)
    return () => {
      window.removeEventListener('beforeunload', stop)
      stop()
      audioRef.current?.pause()
    }
  }, [])

  const play = useCallback(() => {
    const total = durationRef.current
    const t = total && timeRef.current >= total - 0.5 ? 0 : timeRef.current // 끝까지 들었으면 처음부터
    setError(null)

    if (modeRef.current === 'audio') {
      const a = ensureAudio()
      if (!a.getAttribute('src')) return
      if (Math.abs(a.currentTime - t) > 0.3) a.currentTime = t
      // 볼륨 분석은 CORS 로 불러온 경우에만 (클릭 안에서 시작해야 해서 여기서 연결)
      if (corsRef.current) {
        analyserRef.current ??= createAudioAnalyser(a)
        analyserRef.current.connect()
      }
      playingRef.current = true
      setIsPlaying(true)
      a.play().catch((e) => {
        if (e.name === 'AbortError') return // 재생 중에 주소가 바뀐 경우
        stopPlaying()
        if (e.name === 'NotAllowedError') setError('재생 버튼을 한 번 더 눌러 주세요.')
      })
      return
    }

    if (!synth) {
      setError('이 브라우저는 음성 재생을 지원하지 않아요.')
      return
    }
    const list = sentencesRef.current
    if (!list.length) return
    playingRef.current = true
    setIsPlaying(true)
    speakFrom(indexAt(list, t))
  }, [ensureAudio, speakFrom, stopPlaying])

  const pause = useCallback(() => {
    if (modeRef.current === 'audio') audioRef.current?.pause()
    else stopSpeech()
    stopPlaying()
  }, [stopSpeech, stopPlaying])

  /** 브리핑을 플레이어에 올리기. 같은 브리핑이면 그대로 둠 */
  const load = useCallback(
    (next, { autoplay = false } = {}) => {
      if (!next) return
      // 지난 방송 목록 아이템처럼 대본이 없는 경우 전체를 받아와서 다시 load
      if (!next.timeline) {
        getBriefing(next.date)
          .then((full) => full && load(full, { autoplay }))
          .catch(() => setError('방송을 불러오지 못했어요.'))
        return
      }
      if (briefingRef.current?.date !== next.date) {
        stopSpeech()
        audioRef.current?.pause()
        stopPlaying()
        briefingRef.current = next
        sentencesRef.current = next.timeline.parts.flatMap((p) => p.sentences)
        modeRef.current = next.audio?.url ? 'audio' : 'speech'
        setBriefing(next)
        setTime(0)
        setDuration(next.audio?.duration || next.timeline.total)

        if (modeRef.current === 'audio') {
          const a = ensureAudio()
          a.src = next.audio.url
          a.defaultPlaybackRate = rateRef.current
          a.playbackRate = rateRef.current
        } else {
          audioRef.current?.removeAttribute('src')
        }
      }
      if (autoplay) play()
    },
    [ensureAudio, play, setDuration, setTime, stopPlaying, stopSpeech],
  )

  const toggle = useCallback(() => (playingRef.current ? pause() : play()), [pause, play])

  const seek = useCallback(
    (sec) => {
      const t = Math.min(Math.max(0, sec), durationRef.current || 0)
      if (modeRef.current === 'audio') {
        if (audioRef.current) audioRef.current.currentTime = t
        setTime(t)
        return
      }
      if (playingRef.current) speakFrom(indexAt(sentencesRef.current, t))
      else setTime(t)
    },
    [setTime, speakFrom],
  )

  const skip = useCallback((delta) => seek(timeRef.current + delta), [seek])

  const cycleRate = useCallback(() => {
    const next = RATES[(RATES.indexOf(rateRef.current) + 1) % RATES.length]
    rateRef.current = next
    setRateState(next)
    if (modeRef.current === 'audio') {
      const a = audioRef.current
      if (a) {
        a.defaultPlaybackRate = next
        a.playbackRate = next
      }
      return
    }
    // 읽는 중이면 지금 문장부터 새 속도로 다시 읽기
    if (playingRef.current) speakFrom(indexAt(sentencesRef.current, timeRef.current))
  }, [speakFrom])

  /** orb 용 목소리 크기(0~1). mp3 는 실제 볼륨, 그 외에는 말하는 동안 가짜 파형 */
  const getLevel = useCallback(() => {
    if (!playingRef.current) return 0
    if (modeRef.current === 'audio') {
      const a = audioRef.current
      if (!a || a.paused) return 0
      return analyserRef.current && corsRef.current ? analyserRef.current.getLevel() : fakeLevel()
    }
    return speakingRef.current ? fakeLevel() : 0
  }, [])

  const value = useMemo(
    () => ({ briefing, isPlaying, currentTime, duration, rate, error, load, play, pause, toggle, seek, skip, cycleRate, getLevel }),
    [briefing, isPlaying, currentTime, duration, rate, error, load, play, pause, toggle, seek, skip, cycleRate, getLevel],
  )

  return <PlayerContext.Provider value={value}>{children}</PlayerContext.Provider>
}

export function usePlayer() {
  const ctx = useContext(PlayerContext)
  if (!ctx) throw new Error('usePlayer 는 PlayerProvider 안에서만 쓸 수 있어요')
  return ctx
}
