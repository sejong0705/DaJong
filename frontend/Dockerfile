# 1단계: React 앱 빌드
FROM node:20-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# Vite는 환경변수를 빌드할 때 코드에 넣기 때문에 build arg로 받음
ARG VITE_API_BASE_URL
ARG VITE_USER_API_URL
ENV VITE_API_BASE_URL=$VITE_API_BASE_URL \
    VITE_USER_API_URL=$VITE_USER_API_URL
RUN npm run build

# 2단계: 빌드 결과만 nginx로 서빙 (이미지 용량 줄이기)
FROM nginx:alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80