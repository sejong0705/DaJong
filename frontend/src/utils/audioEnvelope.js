/**
 * mp3 의 '목소리 크기 그래프'(envelope)를 미리 계산해요 → orb 가 재생 위치에 맞춰 읽어요.
 *
 *   const env = await loadEnvelope(url)   // 방송을 불러올 때 한 번
 *   levelAt(env, audio.currentTime)       // 0 ~ 1, requestAnimationFrame 안에서 매 프레임
 *
 * 왜 실시간 분석(AnalyserNode)을 안 쓰나요?
 *   <audio> 소리를 Web Audio(AudioContext)로 통과시키면, 모바일(특히 아이폰)에서 화면이 꺼질 때
 *   AudioContext 가 멈추면서 소리까지 끊겨요. 그래서 재생은 순수 <audio> 로만 하고,
 *   볼륨은 mp3 를 따로 한 번 받아 미리 계산해 둡니다.
 *
 * ⚠️ fetch 로 mp3 를 받으려면 S3 버킷에 CORS(GET 허용) 설정이 필요해요.
 *    없으면 loadEnvelope 가 실패하고 orb 는 가짜 파형으로 움직여요 (재생은 정상).
 */
const STEP = 0.05 // 0.05초 간격으로 볼륨 계산

/** 낮은 샘플레이트로 디코딩해서 메모리를 아껴요 (브라우저가 지원하는 가장 낮은 값부터 시도) */
function offlineContext() {
  const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext
  if (!Ctx) return null
  for (const rate of [8000, 16000, 22050, 44100]) {
    try {
      return new Ctx(1, rate, rate)
    } catch {
      // 이 샘플레이트를 지원하지 않는 브라우저 → 다음 값
    }
  }
  return null
}

function decode(ctx, buf) {
  // 예전 사파리는 콜백 방식만 지원해서 둘 다 받아요
  return new Promise((resolve, reject) => {
    const p = ctx.decodeAudioData(buf, resolve, reject)
    if (p && typeof p.then === 'function') p.then(resolve, reject)
  })
}

export async function loadEnvelope(url) {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`mp3 를 받지 못했어요 (${res.status})`)
  const ctx = offlineContext()
  if (!ctx) throw new Error('이 브라우저는 오디오 분석을 지원하지 않아요')
  const audio = await decode(ctx, await res.arrayBuffer())

  const data = audio.getChannelData(0)
  const win = Math.max(1, Math.round(audio.sampleRate * STEP))
  const levels = new Float32Array(Math.ceil(data.length / win))
  for (let i = 0; i < levels.length; i++) {
    let sum = 0
    const end = Math.min(data.length, (i + 1) * win)
    for (let j = i * win; j < end; j++) sum += data[j] * data[j]
    const rms = Math.sqrt(sum / (end - i * win))
    // 사람 목소리 RMS 는 보통 0.05 ~ 0.3 정도라 키워서 0~1 범위로 맞춰요
    levels[i] = Math.min(1, rms * 3.5)
  }
  return { step: STEP, levels }
}

/** t 초의 볼륨 (앞뒤 값을 이어서 부드럽게) */
export function levelAt(env, t) {
  if (!env || !(t >= 0)) return 0
  const x = t / env.step
  const i = Math.floor(x)
  const a = env.levels[i] ?? 0
  const b = env.levels[i + 1] ?? a
  return a + (b - a) * (x - i)
}