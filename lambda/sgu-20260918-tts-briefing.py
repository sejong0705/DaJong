"""
DawnAir - tts_briefing (Google Cloud Text-to-Speech 음성 합성)
write_script 결과(대본 JSON)를 받아 지역별 방송 mp3를 만들고 S3에 저장한 뒤,
대본에 음성 정보(audio)를 붙여 다음 단계(save_briefing)로 넘긴다.

동작
  1) 재생 순서대로 파트를 만든다: 오프닝 → 날씨(지역별) → 뉴스 꼭지 → 클로징
  2) 파트마다 Google TTS text:synthesize 호출 (요청 1회 입력 5,000바이트 제한이라 파트별로 나눔)
     - 날씨를 뺀 파트는 모든 지역이 같으니 한 번만 합성해서 재사용
     - 파트 끝에 [pause long] 을 넣어 코너가 넘어가는 느낌을 줌
       (음성이 pause 마크업을 지원하지 않으면 자동으로 일반 텍스트로 다시 요청)
  3) 지역별로 mp3 조각을 이어 붙여 audio/YYYY/MM/DD/briefing-{지역}.mp3 로 저장
  4) mp3 프레임을 세서 파트별 실제 시작 시간(챕터)과 전체 길이를 계산

입력: write_script 반환값 그대로
출력: 입력 + "audio": {지역: {"key", "duration", "chapters": [{"key", "start"}]}}
환경 변수: BUCKET, GOOGLE_TTS_API_KEY,
          VOICE_NAME(기본 ko-KR-Chirp3-HD-Zephyr), SPEAKING_RATE(기본 1.1)
Lambda 설정: Python 3.12+ / 타임아웃 2분 / 메모리 256MB / 계층 없음 (표준 라이브러리 urllib 사용)
권한: s3:PutObject
"""
import base64
import json
import os
import re
import urllib.error
import urllib.request

import boto3

BUCKET = os.environ["BUCKET"]
API_KEY = os.environ["GOOGLE_TTS_API_KEY"]
VOICE_NAME = os.environ.get("VOICE_NAME", "ko-KR-Chirp3-HD-Zephyr")
SPEAKING_RATE = float(os.environ.get("SPEAKING_RATE", "1.0"))
TTS_URL = "https://texttospeech.googleapis.com/v1/text:synthesize"

MAX_BYTES = 4000      # Google 한 번에 5,000바이트 제한보다 여유 있게 (한글은 1자 = 3바이트)
PAUSE = " [pause long]"  # 코너 사이 쉼

# 발음 교정 사전: 대본에 이 단어가 나오면 오른쪽처럼 바꿔서 읽게 함
PRONOUNCE = {
    "IT/과학": "IT 과학",
    "환경/기후": "환경 기후",
    "~": "에서 ",          # 2006~2010년 → 2006에서 2010년
    # "LH": "엘에이치",
}

s3 = boto3.client("s3")
_markup_ok = True     # pause 마크업이 거절되면 False 로 바꾸고 이후엔 일반 텍스트로만 요청


# ---------------------------------------------------------------- 합성
def fix_pronounce(text):
    for word, alias in PRONOUNCE.items():
        text = text.replace(word, alias)
    return text


def chunks(text):
    """MAX_BYTES 보다 긴 파트는 문장 단위로 나눈다."""
    out, cur = [], ""
    for s in re.split(r"(?<=[.!?])\s+", text.strip()):
        cand = f"{cur} {s}".strip()
        if cur and len(cand.encode("utf-8")) > MAX_BYTES:
            out.append(cur)
            cur = s
        else:
            cur = cand
    return out + ([cur] if cur else [])


def request_tts(field, text):
    body = {
        "input": {field: text},
        "voice": {"languageCode": "ko-KR", "name": VOICE_NAME},
        "audioConfig": {"audioEncoding": "MP3", "speakingRate": SPEAKING_RATE},
    }
    req = urllib.request.Request(
        f"{TTS_URL}?key={API_KEY}",
        data=json.dumps(body).encode("utf-8"),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=30) as r:
        return base64.b64decode(json.load(r)["audioContent"])


def synth_piece(text, pause):
    global _markup_ok
    if pause and _markup_ok:
        try:
            return request_tts("markup", text + PAUSE)
        except urllib.error.HTTPError as e:
            if e.code != 400:
                raise
            print(f"pause 마크업 미지원 → 일반 텍스트로 전환: {e.read()[:200]!r}")
            _markup_ok = False
    return request_tts("text", text)


def synth(text, pause):
    pieces = chunks(fix_pronounce(text))
    return b"".join(synth_piece(p, pause and i == len(pieces) - 1) for i, p in enumerate(pieces))


# ---------------------------------------------------------------- mp3 길이 계산
# mp3는 일정 길이의 프레임이 이어진 구조라, 프레임 수 × 프레임당 시간 = 재생 시간
_BITRATE = {3: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],      # MPEG-1
            2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]}          # MPEG-2 / 2.5
_RATE = {3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000]}


def mp3_duration(data):
    i, n, total = 0, len(data), 0.0
    if data[:3] == b"ID3":  # 앞에 태그가 있으면 건너뜀
        i = 10 + ((data[6] & 0x7F) << 21 | (data[7] & 0x7F) << 14 | (data[8] & 0x7F) << 7 | (data[9] & 0x7F))
    while i + 4 <= n:
        b1, b2 = data[i + 1], data[i + 2]
        ver, layer = (b1 >> 3) & 3, (b1 >> 1) & 3
        br_i, sr_i, pad = (b2 >> 4) & 15, (b2 >> 2) & 3, (b2 >> 1) & 1
        if data[i] != 0xFF or (b1 & 0xE0) != 0xE0 or ver == 1 or layer != 1 or br_i in (0, 15) or sr_i == 3:
            i += 1
            continue
        rate = _RATE[ver][sr_i]
        bitrate = _BITRATE[3 if ver == 3 else 2][br_i] * 1000
        samples = 1152 if ver == 3 else 576
        total += samples / rate
        i += (samples // 8) * bitrate // rate + pad
    return total


# ---------------------------------------------------------------- 핸들러
def lambda_handler(event, context):
    script = event
    y, m, d = script["date"].split("-")

    common = [("opening", script["opening"]["speech"])]
    common_tail = [(s["id"], s["speech"]) for s in script["segments"]]
    common_tail.append(("closing", script["closing"]["speech"]))

    # 지역과 상관없는 파트는 한 번만 합성
    cache = {}
    for key, text in common + common_tail:
        cache[key] = synth(text, pause=key != "closing")
    calls = len(cache)

    audio = {}
    for region, w in script["weather"].items():
        parts = common + [("weather", w["speech"])] + common_tail
        weather_mp3 = synth(w["speech"], pause=True)
        calls += 1

        data, chapters, t = b"", [], 0.0
        for key, _ in parts:
            piece = weather_mp3 if key == "weather" else cache[key]
            chapters.append({"key": key, "start": round(t, 2)})
            t += mp3_duration(piece)
            data += piece

        k = f"audio/{y}/{m}/{d}/briefing-{region}.mp3"
        s3.put_object(Bucket=BUCKET, Key=k, Body=data, ContentType="audio/mpeg")
        audio[region] = {"key": k, "duration": round(t, 1), "chapters": chapters}
        print(f"{region}: {round(t)}초, {len(data) // 1024}KB → s3://{BUCKET}/{k}")

    print(f"Google TTS 파트 {calls}개 합성 ({VOICE_NAME}, {SPEAKING_RATE}배속)")
    return {**script, "audio": audio}