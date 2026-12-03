import { useEffect, useRef } from 'react'
import { usePlayer } from '../context/PlayerContext'
import { PALETTE, createVoiceSignal, mix, pageIsDark, sample } from './orbShared'

/**
 * 가는 선 여러 가닥이 꼬이며 흐르는 파동 리본 (canvas 2D, 라이브러리 없음)
 *
 * - 선마다 같은 파동을 따라가지만 위상이 조금씩 달라서, 리본이 꼬였다 풀렸다 해요.
 * - 양 끝은 가늘게 모이고 가운데가 부풀어요.
 * - 주변에 작은 점이 떠다녀요.
 *
 * 상태
 *   소리 없음 → 라벤더·하늘색 파스텔, 낮고 잔잔한 물결
 *   소리 있음 → 피치·핑크·민트 파스텔, 물결이 높아지고 빨라지며 더 크게 꼬임
 *
 * props
 *   size     : 크기 기준(px). 없으면 CSS 변수 --size (기본 240). 가로 1.9배 · 세로 1.1배
 *   playing, getLevel : 주면 PlayerContext 대신 사용
 *   dark     : 어두운 배경용 색/합성. 없으면 페이지 color-scheme 을 따라요
 */

const LINES = 34

export default function WaveOrb({ size, playing, getLevel: getLevelProp, dark }) {
  const player = usePlayer()
  const isPlaying = playing ?? player.isPlaying
  const getLevel = getLevelProp ?? player.getLevel

  const wrapRef = useRef(null)
  const canvasRef = useRef(null)
  const playingRef = useRef(isPlaying)
  playingRef.current = isPlaying
  const darkRef = useRef(dark)
  darkRef.current = dark

  useEffect(() => {
    const wrap = wrapRef.current
    const canvas = canvasRef.current
    if (!wrap || !canvas) return
    const ctx = canvas.getContext('2d')
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

    let W = 0
    let H = 0
    let dpr = 1
    const resize = () => {
      W = wrap.clientWidth
      H = wrap.clientHeight
      dpr = Math.min(2, window.devicePixelRatio || 1)
      canvas.width = Math.round(W * dpr)
      canvas.height = Math.round(H * dpr)
    }
    resize()
    const ro = new ResizeObserver(resize)
    ro.observe(wrap)

    // 떠다니는 점: 리본 위 위치(u), 리본에서 떨어진 정도(off), 흐르는 속도, 반짝임 위상
    const dots = Array.from({ length: 70 }, () => ({
      u: Math.random(),
      off: (Math.random() - 0.5) * 2,
      sp: 0.006 + Math.random() * 0.014,
      tw: Math.random() * Math.PI * 2,
      r: 0.6 + Math.random() * 1.2,
    }))

    const sig = createVoiceSignal()
    let raf
    let flow = 0
    let last = performance.now()

    /** u(0~1) 위치에서 v(-0.5~0.5)번째 선의 y */
    const waveY = (u, v, A, twist, cy) => {
      const env = Math.pow(Math.sin(Math.PI * u), 1.4) // 양 끝은 모이고 가운데는 부풀게
      const main = Math.sin(u * Math.PI * 2 * 1.6 + flow + v * twist)
      const sub = 0.5 * Math.sin(u * Math.PI * 2 * 2.7 - flow * 1.3 + v * twist * 0.6)
      const spread = v * 0.9 * Math.cos(u * Math.PI * 2 + flow * 0.5) // 선끼리 벌어졌다 모였다
      return cy + env * A * (main + sub + spread)
    }

    const tick = (now) => {
      const dt = Math.min(0.05, (now - last) / 1000)
      last = now
      const t = now / 1000
      const { level, voice } = sig.update(playingRef.current ? getLevel() : 0)

      // 물결이 흐르는 속도 — 숫자를 줄이면 더 천천히 (조용할 때 / 말할 때 더해지는 만큼 / 볼륨만큼)
      if (!reduce) flow += dt * (0.25 + voice * 0.55 + level * 0.35)

      const isDark = darkRef.current ?? pageIsDark()
      const pal = PALETTE[isDark ? 'dark' : 'light']
      const breathe = reduce ? 0 : Math.sin(t * 1.1) * 0.03 * (1 - voice)
      const A = H * (0.13 + breathe + voice * 0.08 + level * 0.07) // 물결 높이
      const twist = 2.2 + voice * 2.2 + level * 1.5 // 꼬임 정도
      const cy = H / 2

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.clearRect(0, 0, W, H)
      ctx.globalCompositeOperation = isDark ? 'lighter' : 'source-over'

      // 가로 방향 파스텔 그라데이션 (조용함 ↔ 말함 색을 섞어서)
      const grad = ctx.createLinearGradient(0, 0, W, 0)
      for (let k = 0; k <= 4; k++) {
        const u = k / 4
        const c = mix(sample(pal.quiet, u * 0.9), sample(pal.warm, u * 0.9 + flow * 0.02), voice)
        grad.addColorStop(u, `rgb(${c[0] | 0},${c[1] | 0},${c[2] | 0})`)
      }
      ctx.strokeStyle = grad
      ctx.lineWidth = 1
      ctx.lineCap = 'round'

      const step = Math.max(3, W / 160)
      for (let j = 0; j < LINES; j++) {
        const v = j / (LINES - 1) - 0.5
        // 가운데 선은 진하게, 바깥 선은 흐리게
        ctx.globalAlpha = (0.18 + (1 - Math.abs(v) * 2) * 0.5) * (isDark ? 0.85 : 0.75)
        ctx.beginPath()
        for (let x = 0; x <= W + 0.5; x += step) {
          const y = waveY(x / W, v, A, twist, cy)
          if (x === 0) ctx.moveTo(x, y)
          else ctx.lineTo(x, y)
        }
        ctx.stroke()
      }

      // 떠다니는 점
      ctx.fillStyle = grad
      for (const d of dots) {
        if (!reduce) d.u = (d.u + dt * d.sp * (1 + voice * 0.8)) % 1
        const env = Math.sin(Math.PI * d.u)
        const y = waveY(d.u, 0, A, twist, cy) + d.off * (H * 0.12 + A * 0.8) * env
        ctx.globalAlpha = env * (0.25 + 0.55 * (0.5 + 0.5 * Math.sin(t * 2 + d.tw))) * (0.5 + voice * 0.5)
        ctx.beginPath()
        ctx.arc(d.u * W, y, d.r, 0, Math.PI * 2)
        ctx.fill()
      }
      ctx.globalAlpha = 1

      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)

    return () => {
      cancelAnimationFrame(raf)
      ro.disconnect()
    }
  }, [getLevel])

  return (
    <div
      ref={wrapRef}
      className="wave-orb"
      style={{
        '--size': size ? `${size}px` : undefined,
        width: 'min(100%, calc(var(--size, 240px) * 1.9))',
        height: 'calc(var(--size, 240px) * 1.1)',
      }}
      aria-hidden="true"
    >
      <canvas ref={canvasRef} style={{ width: '100%', height: '100%', display: 'block' }} />
    </div>
  )
}
