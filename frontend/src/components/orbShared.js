/**
 * orb 들이 같이 쓰는 것
 *   - createVoiceSignal : 볼륨(getLevel 0~1)을 부드러운 level · voice 신호로 바꿔요
 *   - PALETTE           : 파스텔 팔레트 (조용할 때 quiet / 말할 때 warm, 배경 밝기별)
 */

/**
 * level : 볼륨을 천천히 따라가는 값 (크기가 갑자기 커지지 않게)
 * voice : 소리가 나는 중인지 0 ↔ 1. 켜질 땐 0.2초쯤, 꺼질 땐 0.7초쯤 걸려서
 *         단어 사이 짧은 쉼에는 깜빡이지 않아요.
 */
export function createVoiceSignal() {
  const s = { level: 0, voice: 0 }
  s.update = (raw) => {
    s.level += (raw - s.level) * (raw > s.level ? 0.12 : 0.05)
    const speaking = raw > 0.06 ? 1 : 0
    s.voice += (speaking - s.voice) * (speaking > s.voice ? 0.08 : 0.025)
    return s
  }
  return s
}

// 어두운 배경은 밝은 파스텔, 밝은 배경은 조금 더 진하게 해야 보여요
export const PALETTE = {
  dark: {
    quiet: [[200, 190, 255], [180, 210, 255], [225, 200, 250]],
    warm: [[255, 205, 180], [255, 190, 215], [185, 235, 220], [205, 195, 255]],
  },
  light: {
    quiet: [[140, 150, 230], [120, 172, 235], [176, 142, 226]],
    warm: [[240, 146, 122], [234, 132, 172], [96, 188, 168], [150, 140, 235]],
  },
}

/** 팔레트를 원처럼 이어서 u(0~1) 위치의 색 */
export function sample(pal, u) {
  const x = (((u % 1) + 1) % 1) * pal.length
  const i = Math.floor(x)
  const f = x - i
  const a = pal[i]
  const b = pal[(i + 1) % pal.length]
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f]
}

/** 두 색 섞기 (t: 0 → a, 1 → b) */
export function mix(a, b, t) {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]
}

/** 페이지가 다크 모드인지 */
export function pageIsDark() {
  return getComputedStyle(document.documentElement).colorScheme === 'dark'
}
