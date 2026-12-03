/**
 * <audio> 요소의 실시간 볼륨을 읽어요 (Web Audio API · AnalyserNode)
 *
 *   const analyser = createAudioAnalyser(audio)
 *   analyser.connect()   // 재생 버튼을 누를 때 호출 (브라우저 정책상 사용자 동작 안에서 시작해야 함)
 *   analyser.getLevel()  // 0 ~ 1 볼륨. requestAnimationFrame 안에서 매 프레임 읽기
 *
 * ⚠️ 오디오가 다른 도메인(S3 등)에 있으면
 *   - <audio crossOrigin="anonymous"> 로 불러와야 하고
 *   - S3 응답에 CORS 헤더(Access-Control-Allow-Origin)가 있어야 해요.
 *   CORS 없이 연결하면 createMediaElementSource 를 거친 소리가 "무음"이 됩니다.
 */
export function createAudioAnalyser(audio) {
  let ctx = null
  let analyser = null
  let buf = null

  const connect = () => {
    if (ctx) {
      // 이미 연결됨 → 일시정지 상태였다면 다시 깨우기
      if (ctx.state === 'suspended') ctx.resume()
      return
    }
    const Ctx = window.AudioContext || window.webkitAudioContext
    if (!Ctx) return

    ctx = new Ctx()
    // 한 <audio> 요소에 MediaElementSource 는 딱 한 번만 만들 수 있어요
    const source = ctx.createMediaElementSource(audio)
    analyser = ctx.createAnalyser()
    analyser.fftSize = 512
    analyser.smoothingTimeConstant = 0.8
    source.connect(analyser)
    analyser.connect(ctx.destination) // 스피커로도 계속 소리가 나가야 해요
    buf = new Uint8Array(analyser.fftSize)
  }

  /** 현재 볼륨(RMS)을 0~1 로 정규화 */
  const getLevel = () => {
    if (!analyser) return 0
    analyser.getByteTimeDomainData(buf)
    let sum = 0
    for (let i = 0; i < buf.length; i++) {
      const v = (buf[i] - 128) / 128
      sum += v * v
    }
    const rms = Math.sqrt(sum / buf.length)
    // 사람 목소리 RMS 는 보통 0.05 ~ 0.3 정도라 키워서 0~1 범위로 맞춰요
    return Math.min(1, rms * 3.5)
  }

  return { connect, getLevel }
}
