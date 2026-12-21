// credentialStore.js
// Electron 내장 safeStorage는 Windows에서 DPAPI(CryptProtectData)를 그대로 사용합니다.
// 즉, C# 쪽에서 구상했던 "현재 Windows 계정에 바인딩된 암호화 저장"과 동일한 보안 수준을
// 별도 네이티브 코드 없이 얻을 수 있습니다. (macOS는 Keychain, Linux는 libsecret로 자동 대응)

const { app, safeStorage } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const CONFIG_DIR = path.join(app.getPath('userData'), 'PortalPet');
const CONFIG_PATH = path.join(CONFIG_DIR, 'config.json');

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    return {
      region: '', subdomain: '', encryptedPasswordBase64: '', runAtStartup: false,
      autoLaunchMessenger: false, autoLaunchSchedule: false, minimizeMessengerOnLaunch: true,
      customLinks: [],
      autoLogin: true, // 기본값: 비밀번호 저장해서 자동 로그인
      browserChannel: 'chrome', // 기본값: 크롬 사용 ('chrome' | 'msedge')
      panelOpacity: 0.92, // 메뉴(펼침 패널) 배경 투명도, 0.2~1
      dashboardAutoRefresh: true, // 나이스 미결/협조함, K-에듀파인 결재(긴급) 자동 확인
      dashboardRefreshMinutes: 5, // 확인 주기(분)
      // 교외체험학습신청서/보고서관리 접수대기/미상신 건수 자동 확인 - 기본 꺼짐. (수정, 사용자
      // 재현: 15분 간격으로 하루 종일 돌다가 나이스 세션이 자주 끊겨 로그인 탭이 수십 개씩
      // 쌓이는 문제가 있었다) 더는 분 단위 주기를 쓰지 않고, 매일 정해진 두 시각에만 확인한다.
      // (신규, 사용자 요청) 그 두 시각을 설정 화면에서 직접 바꿀 수 있다.
      fieldTripCheckTime1: '08:50', // 확인 시각 1("HH:MM")
      fieldTripCheckTime2: '15:00', // 확인 시각 2("HH:MM")
      fieldTripApplyAutoRefresh: false,
      fieldTripReportAutoRefresh: false,
      panelAutoCloseEnabled: false, // 메뉴(펼침 패널)를 일정 시간 뒤 자동으로 접을지 여부 - 기본 꺼짐
      panelAutoCloseSeconds: 10, // 자동으로 접히기까지 걸리는 시간(초)
      neisRoleMode: '학급담임', // 나이스 출결관리 등에서 쓸 역할 - '학급담임' | '부서장' | 'custom'
      neisRoleCustomText: '', // neisRoleMode가 'custom'일 때 직접 입력한 역할 탭 이름
      certUserName: '', // 인증서가 여러 개 등록된 PC에서 선택할 인증서의 "사용자" 이름(비어있으면 선택 단계 생략)
      hiddenMenuItems: [], // 캐릭터 메뉴 패널에서 숨길 하위 메뉴 key 목록(예: 'neis_attendance') - 기본값 빈 배열(전부 표시)
      // (신규, 사용자 요청) 캐릭터 이미지 커스터마이즈 - 값이 비어있으면 기본 호랑이 이미지를 쓰고,
      // 경로가 있으면 그 이미지로 대체한다. idle=평상시, dragging=드래그할 때, sleep=오래 안 쓸 때(대기).
      characterImages: { idle: '', dragging: '', sleep: '' },
    };
  }
  // 기존에 저장된 config.json에는 이 필드들이 없을 수 있어(과거 버전 사용자) 기본값으로 채워준다.
  return {
    autoLaunchMessenger: false, autoLaunchSchedule: false, minimizeMessengerOnLaunch: true, customLinks: [], autoLogin: true,
    browserChannel: 'chrome', panelOpacity: 0.92, dashboardAutoRefresh: true, dashboardRefreshMinutes: 5,
    fieldTripCheckTime1: '08:50', fieldTripCheckTime2: '15:00',
    fieldTripApplyAutoRefresh: false,
    fieldTripReportAutoRefresh: false,
    panelAutoCloseEnabled: false, panelAutoCloseSeconds: 10,
    neisRoleMode: '학급담임', neisRoleCustomText: '', certUserName: '',
    hiddenMenuItems: [],
    characterImages: { idle: '', dragging: '', sleep: '' },
    ...JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8')),
  };
}

function saveConfig(config) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf-8');
}

function encryptPassword(plainPassword) {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('이 OS에서는 safeStorage 암호화를 사용할 수 없습니다.');
  }
  return safeStorage.encryptString(plainPassword).toString('base64');
}

// (신규, 사용자 재현: 2026-12-18 Windows 계정 비밀번호 변경 뒤 자동 로그인 중단) Windows 계정 비밀번호
// 변경/초기화, 프로필 이전 등으로 safeStorage 암호화 키가 바뀌면 예전에 저장한 비밀번호는 영영
// 복호화되지 않는다. 날것의 Electron 오류 대신 사용자가 할 일을 알려주는 전용 오류로 바꿔 던진다.
const PASSWORD_UNREADABLE_MESSAGE =
  '저장된 비밀번호를 읽을 수 없습니다(Windows 계정 변경 등으로 암호화 키가 바뀐 경우). 설정에서 인증서 비밀번호를 다시 입력해 저장해 주세요.';

class PasswordUnreadableError extends Error {
  constructor(cause) {
    super(PASSWORD_UNREADABLE_MESSAGE);
    this.name = 'PasswordUnreadableError';
    this.code = 'PASSWORD_UNREADABLE';
    this.cause = cause;
  }
}

function decryptPassword(encryptedBase64) {
  try {
    const buf = Buffer.from(encryptedBase64, 'base64');
    return safeStorage.decryptString(buf);
  } catch (err) {
    throw new PasswordUnreadableError(err);
  }
}

module.exports = {
  loadConfig, saveConfig, encryptPassword, decryptPassword,
  PasswordUnreadableError, PASSWORD_UNREADABLE_MESSAGE,
};
