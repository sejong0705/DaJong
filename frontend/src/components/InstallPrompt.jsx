import { useEffect, useState } from 'react'

// 안드로이드 크롬의 설치 이벤트는 페이지 로드 직후 한 번만 오기 때문에
// 컴포넌트가 화면에 뜨기 전에 놓치지 않도록 모듈이 로드될 때 바로 잡아 둬요.
let deferredPrompt = null
const listeners = new Set()
if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault() // 크롬 기본 미니 배너 대신 우리 화면을 띄움
    deferredPrompt = e
    listeners.forEach((fn) => fn())
  })
}

const DISMISS_KEY = 'dawnair-install-dismissed'
const DISMISS_DAYS = 3 // '나중에' 누르면 3일 동안 안 띄움

function getPlatform() {
  const ua = navigator.userAgent
  const isIOS = /iPhone|iPad|iPod/.test(ua) || (ua.includes('Mac') && 'ontouchend' in document)
  const isAndroid = /Android/.test(ua)
  const isInApp = /KAKAOTALK|NAVER|Instagram|FBAN|FBAV|Line\//i.test(ua)
  const isMobile = isIOS || isAndroid
  const isStandalone =
    window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true
  return { isIOS, isAndroid, isInApp, isMobile, isStandalone }
}

function wasDismissedRecently() {
  try {
    const t = Number(localStorage.getItem(DISMISS_KEY))
    return t && Date.now() - t < DISMISS_DAYS * 24 * 60 * 60 * 1000
  } catch {
    return false
  }
}

export default function InstallPrompt() {
  const [open, setOpen] = useState(false)
  const [mode, setMode] = useState(null) // 'android' | 'ios' | 'inapp'
  const [canPrompt, setCanPrompt] = useState(!!deferredPrompt)

  useEffect(() => {
    const p = getPlatform()
    if (!p.isMobile || p.isStandalone || wasDismissedRecently()) return

    if (p.isInApp) setMode('inapp')
    else if (p.isIOS) setMode('ios')
    else setMode('android')

    const sync = () => setCanPrompt(!!deferredPrompt)
    listeners.add(sync)

    // 첫 화면을 잠깐 보여준 뒤에 띄움
    const timer = setTimeout(() => setOpen(true), 1500)

    const onInstalled = () => setOpen(false)
    window.addEventListener('appinstalled', onInstalled)

    return () => {
      listeners.delete(sync)
      clearTimeout(timer)
      window.removeEventListener('appinstalled', onInstalled)
    }
  }, [])

  const dismiss = () => {
    try {
      localStorage.setItem(DISMISS_KEY, String(Date.now()))
    } catch {}
    setOpen(false)
  }

  const install = async () => {
    if (!deferredPrompt) return
    deferredPrompt.prompt()
    const { outcome } = await deferredPrompt.userChoice
    deferredPrompt = null
    setCanPrompt(false)
    if (outcome === 'accepted') setOpen(false)
    else dismiss()
  }

  // 안드로이드인데 설치 이벤트가 아직 안 왔으면(조건 미충족·이미 설치 등) 띄우지 않음
  if (!open || !mode || (mode === 'android' && !canPrompt)) return null

  return (
    <div style={s.backdrop} onClick={dismiss}>
      <div style={s.sheet} onClick={(e) => e.stopPropagation()} role="dialog" aria-label="앱 설치 안내">
        <img src="/icon-192.png" alt="" style={s.icon} />
        <h2 style={s.title}>DawnAir를 홈 화면에 추가하세요</h2>

        {mode === 'android' && (
          <>
            <p style={s.desc}>앱처럼 바로 열고, 화면이 꺼져도 아침 브리핑을 이어 들을 수 있어요.</p>
            <button style={s.primary} onClick={install}>앱 설치하기</button>
          </>
        )}

        {mode === 'ios' && (
          <ol style={s.steps}>
            <li>
              아래쪽 <b>공유 버튼</b>
              <ShareIcon />을 눌러 주세요
            </li>
            <li>
              <b>‘홈 화면에 추가’</b>를 선택해 주세요
            </li>
            <li>
              오른쪽 위 <b>‘추가’</b>를 누르면 끝!
            </li>
          </ol>
        )}

        {mode === 'inapp' && (
          <p style={s.desc}>
            지금 브라우저에서는 설치가 안 돼요.
            <br />
            오른쪽 위 메뉴에서 <b>‘다른 브라우저로 열기’</b>를 눌러
            <br />
            Chrome이나 Safari에서 열어 주세요.
          </p>
        )}

        <button style={s.secondary} onClick={dismiss}>나중에</button>
      </div>
    </div>
  )
}

function ShareIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" style={{ verticalAlign: '-3px', margin: '0 4px' }}
      fill="none" stroke="#2F6FEB" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 3v12" />
      <path d="M8 7l4-4 4 4" />
      <path d="M5 11v8a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-8" />
    </svg>
  )
}

const s = {
  backdrop: {
    position: 'fixed', inset: 0, zIndex: 1000,
    background: 'rgba(30, 20, 15, 0.35)',
    display: 'flex', alignItems: 'flex-end', justifyContent: 'center',
  },
  sheet: {
    width: '100%', maxWidth: 480,
    background: '#F7F5F2', color: '#2B2522',
    borderRadius: '24px 24px 0 0',
    padding: '28px 24px calc(20px + env(safe-area-inset-bottom))',
    textAlign: 'center',
    boxShadow: '0 -8px 30px rgba(0,0,0,0.12)',
  },
  icon: { width: 64, height: 64, borderRadius: 16, marginBottom: 12 },
  title: { fontSize: 18, fontWeight: 700, margin: '0 0 8px' },
  desc: { fontSize: 14, lineHeight: 1.6, color: '#6B625C', margin: '0 0 20px' },
  steps: {
    textAlign: 'left', fontSize: 14, lineHeight: 1.9, color: '#4A423D',
    margin: '8px auto 20px', paddingLeft: 22, maxWidth: 300,
  },
  primary: {
    width: '100%', padding: '14px 0', border: 'none', borderRadius: 14,
    background: 'linear-gradient(135deg, #FFCB9F, #F29C86)', color: '#fff',
    fontSize: 16, fontWeight: 700, marginBottom: 8, cursor: 'pointer',
  },
  secondary: {
    width: '100%', padding: '12px 0', border: 'none', background: 'transparent',
    color: '#8A817B', fontSize: 14, cursor: 'pointer',
  },
}