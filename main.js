// PortalPet - main.js
// clawd-on-desk(https://github.com/rullerzhou-afk/clawd-on-desk)의 "미니 모드"(화면 가장자리에
// 숨어 있다가 마우스를 올리면 튀어나오는 방식)와 시스템 트레이 UX를 참고해 새로 구현.
// 코드/아트워크는 그대로 가져오지 않고, 우리 목적(원클릭 업무포털 접속)에 맞게 최소 구성으로 재작성.

const { app, BrowserWindow, Tray, Menu, screen, ipcMain, shell, Notification, dialog } = require('electron');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { autoUpdater } = require('electron-updater');
const credentialStore = require('./engine/credentialStore');
const loginEngine = require('./engine/loginEngine');
const { REGIONS, buildPortalUrl, GONE_URL_BY_SUBDOMAIN } = require('./engine/regionMap');
const { listBrowserProfiles, findBrowserExecutable } = require('./engine/browserProfiles');
const { startDialogSuppressor, stopDialogSuppressor } = require('./engine/dialogSuppressor');
const { startFileLogger, getLogFilePath } = require('./engine/fileLogger');
const certAgentWatch = require('./engine/certAgentWatch');

// 중복 실행 방지 - 이게 없으면(원래 없었음) Windows 시작프로그램 등록이 중복되거나(예: 예전
// 버전이 만들어둔 시작프로그램 폴더 바로가기 + 이후 추가된 트레이 체크박스의 레지스트리 등록이
// 함께 남는 경우) 재부팅 시 PortalPet 프로세스가 두 개 뜨는 문제가 생긴다. 각 인스턴스가 독립적으로
// runStartupAutoLaunch()를 실행해 브라우저 자동화(메신저/일정 로그인)를 동시에 두 벌 돌리면서
// 같은 탭을 서로 가로채 빈 화면이 여러 개 뜨는 현상까지 함께 설명된다. 두 번째 인스턴스는 아무것도
// 하지 않고 즉시 종료하고, 대신 이미 떠 있는 기존 창을 보여준다.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
  return;
}
app.on('second-instance', () => {
  ensureWindow();
  if (win) { win.show(); win.focus(); }
});

// 배포판(패키지된 exe)은 콘솔 창이 없어서 console.log를 볼 방법이 없다 - 이번 세션에서 겪은
// 여러 버그가 전부 npm start(터미널 보이는 개발 모드)에서 붙여받은 로그로만 진단 가능했다.
// 트레이 메뉴의 "로그 폴더 열기"로 사용자가 이 파일을 쉽게 찾아 보내줄 수 있게 한다.
startFileLogger(app.getPath('userData'));

// Windows 알림에 "Electron" 대신 "PortalPet"으로 표시되도록 AppUserModelID를 지정한다
// (package.json build.appId와 동일한 값 - 나중에 배포판이 그 id로 시작 메뉴 바로가기를 만듦).
// (주의) app.setName()으로 앱 이름 자체를 바꾸는 방법도 있지만, app.getPath('userData')가
// 그 이름(package.json "name": "portal-pet")을 그대로 폴더명으로 쓰고 있어서 - loginEngine의
// browser-profile 폴더, credentialStore의 저장된 설정/비밀번호가 전부 그 경로 아래 있다 -
// 이름을 바꾸면 기존에 저장돼 있던 프로필/설정을 다른 폴더에서 찾게 돼 못 보게 되는 부작용이
// 있다. 그래서 저장 경로와 무관한 AppUserModelID만 따로 지정한다.
if (process.platform === 'win32') {
  app.setAppUserModelId('com.portalpet.app');
}

// ===== 설정 =====
const PET_SIZE = 96;          // 대기 상태 캐릭터 크기(px)
const PANEL_WIDTH = 340;      // 펼침 패널 폭(px) - 자주 가는 사이트 2열 배치로 style.css #panel 폭을 늘려 맞춤
const PANEL_HEIGHT = 360;     // 펼침 패널 높이(px)
const EDGE_MARGIN = 8;        // 화면 가장자리에서 살짝 보이는 여백(px), 미니모드일 때
const HOVER_POLL_MS = 150;
const RELEASES_URL = 'https://github.com/khamissemrekr/portal-pet/releases'; // 자동 확인 실패 시 안내용

// (신규, 사용자 요청) 설정 화면 "화면" 탭에서 배경이 투명한 이미지를 올려 기본 호랑이 캐릭터
// 대신 쓸 수 있게 한다. 평상시/드래그할 때/오래 안 쓸 때(대기) 3가지만 개별 지정 가능 - 실행
// 중/성공/실패 포즈는 renderer.js에서 "평상시" 이미지를 설정했을 때만 그걸로 통일해 이질감을
// 없앤다(원본 파일이 나중에 옮겨지거나 지워져도 안 깨지도록 앱 데이터 폴더에 복사해 둔다).
const CHARACTER_IMAGE_POSES = ['idle', 'dragging', 'sleep'];
const CHARACTER_IMAGES_DIR = path.join(app.getPath('userData'), 'PortalPet', 'character-images');

let win;
let setupWin;
let aboutWin;
let tray;
let isExpanded = false;
let isMiniMode = false;
let hoverTimer = null;

// (신규, 사용자 요청) 캐릭터를 끌어 옮긴 위치를 저장해 두고 다음 실행 때 그 자리에서 시작한다.
// 저장된 위치가 지금 연결된 어느 모니터의 작업 영역에도 온전히 들어가지 않으면(모니터 분리,
// 해상도 변경 등) 화면 밖에 숨어버리지 않도록 기본 위치를 쓴다.
function savedPetPositionIfVisible() {
  const pos = credentialStore.loadConfig().petPosition;
  if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return null;
  const fits = screen.getAllDisplays().some(({ workArea: a }) =>
    pos.x >= a.x && pos.y >= a.y && pos.x + PET_SIZE <= a.x + a.width && pos.y + PET_SIZE <= a.y + a.height
  );
  return fits ? pos : null;
}

let savePetPositionTimer = null;
function savePetPositionSoon(pos) {
  if (savePetPositionTimer) clearTimeout(savePetPositionTimer);
  // 드래그 중에는 mousemove마다 호출되므로, 멈춘 뒤 한 번만 설정 파일에 쓴다.
  savePetPositionTimer = setTimeout(() => {
    savePetPositionTimer = null;
    const config = credentialStore.loadConfig();
    config.petPosition = { x: pos.x, y: pos.y };
    credentialStore.saveConfig(config);
  }, 500);
}

function createWindow() {
  const display = screen.getPrimaryDisplay();
  const { width: sw, height: sh } = display.workAreaSize;
  const savedPos = savedPetPositionIfVisible();

  win = new BrowserWindow({
    width: PET_SIZE,
    height: PET_SIZE,
    x: savedPos ? savedPos.x : sw - PET_SIZE - 40,
    y: savedPos ? savedPos.y : Math.round(sh / 2 - PET_SIZE / 2),
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    resizable: false,
    skipTaskbar: true,
    hasShadow: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
    },
  });

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.setAlwaysOnTop(true, 'screen-saver');

  win.on('closed', () => {
    win = null;
    stopHoverWatch();
  });

  // 클릭 스루는 쓰지 않음(캐릭터 자체가 클릭 대상이라). 필요 시 렌더러에서
  // -webkit-app-region 등으로 드래그 가능 영역만 분리.
}

// win이 죽어있으면(크래시/닫힘 등 어떤 이유로든) 다시 만든다. 트레이 클릭 등
// 언제 어디서 호출될지 모르는 진입점들은 전부 이걸 먼저 거치게 한다.
function ensureWindow() {
  if (!win || win.isDestroyed()) {
    createWindow();
    isExpanded = false;
    petAnchor = null;
  }
}

// 메뉴(펼침 패널) 자동 닫힘 타이머 - 설정에서 켠 경우, 펼친 뒤 지정한 시간이 지나면 자동으로
// 접는다. 사용자가 그 전에 직접 접거나 다시 펼치면 이전 타이머는 지우고 새로 잡는다.
let panelAutoCloseTimer = null;
function clearPanelAutoCloseTimer() {
  if (panelAutoCloseTimer) clearTimeout(panelAutoCloseTimer);
  panelAutoCloseTimer = null;
}

// (버그 수정, 사용자 재현: "캐릭터를 옮겨 둔 곳이 아니라 계속 초기 위치에서 창이 열림") 펼칠 때
// x를 항상 "화면 오른쪽 끝 - 창 폭 - 40"으로 고정해서, 캐릭터를 어디로 옮겨 두든 메뉴가 초기
// 위치에서 열렸고 접을 때도 그 자리에 남았다. 펼치기 직전 캐릭터의 위치(petAnchor)를 기억해
// 그 자리를 기준으로 펼치고(캐릭터가 패널 왼쪽에 있는 레이아웃이라 x/y를 그대로 쓴다), 화면
// 밖으로 넘칠 때만 안쪽으로 밀어 넣는다. 접을 때는 캐릭터를 원래 자리로 되돌린다.
let petAnchor = null; // 펼쳐진 동안 캐릭터가 "있어야 할" 화면 좌표 {x, y}

function expandedBoundsFor(anchor, height) {
  const width = PET_SIZE + PANEL_WIDTH;
  const area = screen.getDisplayNearestPoint(anchor).workArea;
  const clampedHeight = Math.min(height, area.height - 40);
  return {
    x: Math.max(area.x, Math.min(anchor.x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(anchor.y, area.y + area.height - clampedHeight - 20)),
    width,
    height: clampedHeight,
  };
}

function togglePanel() {
  ensureWindow();
  isExpanded = !isExpanded;
  const bounds = win.getBounds();

  clearPanelAutoCloseTimer();

  if (isExpanded) {
    petAnchor = { x: bounds.x, y: bounds.y };
    win.setBounds(expandedBoundsFor(petAnchor, Math.max(PET_SIZE, PANEL_HEIGHT)));
    const config = credentialStore.loadConfig();
    if (config.panelAutoCloseEnabled) {
      const ms = Math.max(1, Number(config.panelAutoCloseSeconds) || 10) * 1000;
      panelAutoCloseTimer = setTimeout(() => {
        panelAutoCloseTimer = null;
        if (isExpanded) togglePanel(); // 그 사이 사용자가 직접 접었으면(isExpanded=false) 아무것도 안 함
      }, ms);
    }
  } else {
    const anchor = petAnchor || { x: bounds.x, y: bounds.y };
    petAnchor = null;
    win.setBounds({ x: anchor.x, y: anchor.y, width: PET_SIZE, height: PET_SIZE });
  }
  win.webContents.send('panel-state', isExpanded);
}

// (신규, 사용자 요청: "메뉴가 늘어났을 때 팝업 메뉴의 세로가 길어지도록") 펼침 패널의 세로
// 길이는 원래 PANEL_HEIGHT 고정값이었는데, 설정에서 메뉴 항목을 껐다 켰다 하거나 자주 가는
// 사이트를 추가하면 실제 필요한 높이가 달라진다. 렌더러가 자기 콘텐츠의 실제 높이
// (#panel.scrollHeight)를 측정해서 보내주면, 그 값으로 창 높이를 다시 맞춘다 - 펼쳐진
// 상태에서만 의미가 있고(접힌 상태/미니모드는 항상 PET_SIZE 고정), 화면 밖으로 넘치지
// 않도록 화면 높이 기준으로 상한을 둔다.
ipcMain.on('resize-panel', (_evt, contentHeight) => {
  if (!win || win.isDestroyed() || !isExpanded) return;
  const bounds = win.getBounds();
  const anchor = petAnchor || { x: bounds.x, y: bounds.y };
  const next = expandedBoundsFor(anchor, Math.max(PET_SIZE, Math.ceil(Number(contentHeight) || 0)));
  if (next.height === bounds.height && next.y === bounds.y && next.x === bounds.x) return;
  win.setBounds(next);
});

// ===== 미니 모드: 화면 오른쪽 가장자리에 숨었다가 커서를 올리면 튀어나옴 =====
function enterMiniMode() {
  ensureWindow();
  isMiniMode = true;
  const display = screen.getPrimaryDisplay();
  const { width: sw } = display.workAreaSize;
  const bounds = win.getBounds();
  win.setBounds({ ...bounds, x: sw - EDGE_MARGIN, width: PET_SIZE });
  startHoverWatch();
}

function exitMiniMode() {
  isMiniMode = false;
  stopHoverWatch();
}

function startHoverWatch() {
  stopHoverWatch();
  let peeking = false;
  hoverTimer = setInterval(() => {
    if (!win || win.isDestroyed()) { stopHoverWatch(); return; }
    const cursor = screen.getCursorScreenPoint();
    const bounds = win.getBounds();
    const nearEdge = cursor.x >= bounds.x - 20 &&
      cursor.y >= bounds.y - 20 && cursor.y <= bounds.y + bounds.height + 20;

    if (nearEdge && !peeking) {
      peeking = true;
      const display = screen.getPrimaryDisplay();
      win.setBounds({ ...bounds, x: display.workAreaSize.width - PET_SIZE - 10 });
    } else if (!nearEdge && peeking) {
      peeking = false;
      const display = screen.getPrimaryDisplay();
      win.setBounds({ ...bounds, x: display.workAreaSize.width - EDGE_MARGIN });
    }
  }, HOVER_POLL_MS);
}

function stopHoverWatch() {
  if (hoverTimer) clearInterval(hoverTimer);
  hoverTimer = null;
}

// Windows 시작 시 자동 실행 - 트레이 메뉴 체크박스와 설정 창 체크박스 둘 다 같은 OS 설정
// (app.getLoginItemSettings)을 그대로 읽고 쓴다. 함수로 묶어서 개발 모드(npm start) 우회
// 로직(아래 주석)을 한 곳에서만 관리한다.
function devAutoStartArgs() {
  return [path.resolve(process.argv[1] || '.')];
}
function getAutoStartOnLogin() {
  const settings = app.getLoginItemSettings();
  if (app.isPackaged) return settings.openAtLogin;
  // (버그 수정) 개발 모드는 아래 setAutoStartOnLogin에서 path+args를 커스텀으로 등록하는데,
  // Windows에서 Electron의 openAtLogin 값은 "인자 없는 기본 등록"만 true로 쳐준다(실측 확인:
  // 인자를 붙여 등록해도 executableWillLaunchAtLogin/launchItems엔 정상으로 잡히지만 openAtLogin은
  // 항상 false) - 그래서 트레이 메뉴를 아무리 새로고침해도 개발 모드에서는 체크 표시가 절대 안
  // 켜져 있었다. openAtLogin 대신 launchItems에서 우리가 등록한 path+args와 정확히 일치하는
  // 항목이 있는지 직접 확인한다.
  const expectedArgs = devAutoStartArgs();
  return (settings.launchItems || []).some((item) => item.enabled
    && item.path === process.execPath
    && Array.isArray(item.args) && item.args.length === expectedArgs.length
    && item.args.every((a, i) => a === expectedArgs[i]));
}
function setAutoStartOnLogin(enabled) {
  // 개발 모드(npm start)에서 이 옵션을 켜면 path가 electron.exe만 가리켜서(앱 경로 없이) 부팅 시
  // Electron 기본 화면만 뜨는 문제가 있었다. app.isPackaged일 때만 기본값(process.execPath)을
  // 쓰고, 개발 모드에서는 실제 앱 폴더를 args로 명시해 같은 문제가 재발하지 않게 한다.
  const settings = app.isPackaged
    ? { openAtLogin: enabled }
    : { openAtLogin: enabled, path: process.execPath, args: devAutoStartArgs() };
  app.setLoginItemSettings(settings);
}

// ===== 트레이 =====
// (수정) 구분선이 너무 많다는 사용자 지적으로 3그룹(핵심 조작 / 부가 기능·정보 / 종료)으로
// 정리 - 구분선 4개(개발 모드 기준)에서 2개로 줄었다. '설정' 라벨도 예전엔 "설정 (지역/
// 비밀번호)"였는데, 이제 메뉴 패널 하단 톱니 아이콘으로도 설정을 열 수 있어 괄호 설명이
// 중복이라 단순화했다.
//
// (수정) "Windows 시작 시 자동 실행" 체크박스는 Menu.buildFromTemplate 시점의 checked 값이
// 고정되어버려서, 설정 창에서 이 옵션을 바꿔도(save-setup) 트레이 메뉴를 다시 만들기 전까지는
// 체크 표시가 갱신되지 않는 문제가 있었다. 메뉴 빌드를 별도 함수로 빼서 설정 창 저장 직후에도
// refreshTrayMenu()로 다시 그릴 수 있게 한다.
function buildTrayMenu() {
  return Menu.buildFromTemplate([
    { label: '설정', click: openSetupWindow },
    { label: '펼치기/접기', click: togglePanel },
    // (수정) 사용자 요청으로 당장은 필요 없어서 숨김 - enterMiniMode/exitMiniMode 등 기능 코드는 그대로 둔다.
    // { label: '미니 모드', type: 'checkbox', checked: false, click: (item) => item.checked ? enterMiniMode() : exitMiniMode() },
    { type: 'separator' },
    { label: 'Windows 시작 시 자동 실행', type: 'checkbox', checked: getAutoStartOnLogin(),
      click: (item) => setAutoStartOnLogin(item.checked) },
    // (임시/테스트용) 실제 포털 로그인 없이도 알림+배지가 어떻게 보이는지 바로 확인할 수 있도록
    // 임의 값으로 "증가" 상황을 흉내낸다. main.js가 그대로 패키징되는 electron-builder 특성상
    // 수동으로 지우지 않으면 배포판에도 남으므로, app.isPackaged로 개발 모드(npm start)에서만
    // 보이도록 걸러서 npm run dist로 만든 배포판에는 자동으로 빠지게 한다.
    ...(app.isPackaged ? [] : [
      { label: '테스트: 결재/승인 알림 미리보기 (임의 값)', click: testDashboardNotification },
    ]),
    // 문제가 생겼을 때 사용자가 개발자 도구 없이도 로그 파일을 바로 찾아 보낼 수 있도록.
    { label: '로그 폴더 열기', click: () => {
      const logPath = getLogFilePath();
      if (logPath) shell.showItemInFolder(logPath);
      else console.error('[PortalPet] 로그 파일이 아직 준비되지 않음');
    } },
    // (수정) "버전 x.x.x" 표시 + "새 버전 확인" 링크 열기 두 항목을, 버전/새 버전 확인 버튼/문의를
    // 한 곳에 모은 "프로그램 정보" 창 하나로 통합(사용자 요청).
    { label: '프로그램 정보', click: openAboutWindow },
    { type: 'separator' },
    { label: '종료', click: () => app.quit() },
  ]);
}

// 설정 창에서 OS 자체 설정(자동 실행 등)이 바뀐 뒤 트레이 메뉴의 체크 표시를 최신 상태로 다시 그린다.
function refreshTrayMenu() {
  if (tray) tray.setContextMenu(buildTrayMenu());
}

function createTray() {
  tray = new Tray(path.join(__dirname, 'theme', 'tray-icon.png'));
  tray.setToolTip('PortalPet - 원클릭 업무포털');
  tray.setContextMenu(buildTrayMenu());
  tray.on('click', togglePanel);
}

// (수정, 사용자 요청: "프로그램 하단에 이런 로그를 보이지 않도록") 엔진에서 던진 오류를 그대로
// 렌더러에 넘기면 메뉴 하단 오류 상자에 Playwright의 "Call log:" 같은 디버그 원문이 통째로
// 찍혔다. 원문은 console.error로 로그 파일에만 남기고, 화면에는 짧은 안내 문구만 보낸다 -
// 우리가 직접 만든 한글 안내(로그인 실패 등)는 뒤에 붙은 "(원인: ...)"만 떼고 그대로 쓴다.
const LOG_HINT = ' 계속되면 트레이 메뉴 → "로그 폴더 열기"의 로그 파일을 보내 주세요.';
function toUserFacingError(err) {
  const raw = String(err?.message || err || '');
  const head = raw.split('\n')[0];
  if (/Timeout \d+ms exceeded/.test(raw)) {
    return '화면이 응답하지 않아 이동하지 못했습니다. 팝업이 떠 있다면 닫은 뒤 다시 눌러 주세요.' + LOG_HINT;
  }
  if (/has been closed/.test(raw)) {
    return '브라우저가 닫혀 작업을 마치지 못했습니다. 다시 눌러 주세요.';
  }
  if (/net::ERR_/.test(raw)) {
    return '업무포털에 연결하지 못했습니다. 네트워크 상태를 확인한 뒤 다시 시도해 주세요.';
  }
  if (/[가-힣]/.test(head) && !raw.includes('Call log')) {
    return head.replace(/\s*\(원인:.*$/, '').trim();
  }
  return '작업을 마치지 못했습니다. 다시 시도해 주세요.' + LOG_HINT;
}

// 저장된 비밀번호를 복호화하지 못했을 때(암호화 키가 바뀐 경우) 공통 처리: 사용자에게 알리고
// 설정 창을 열어 다시 입력하게 한다. 자동 확인 스케줄러가 주기마다 반복해서 창/알림을 띄우지
// 않도록 앱 실행 한 번당 한 번만 띄운다(사용자가 직접 누른 동작은 force로 항상 설정 창을 연다).
let passwordUnreadableNotified = false;
function handlePasswordUnreadable(err, { force = false } = {}) {
  console.error('[PortalPet] 저장된 비밀번호 복호화 실패 - 재입력 필요:', err?.cause || err);
  if (passwordUnreadableNotified && !force) return;
  passwordUnreadableNotified = true;
  if (Notification.isSupported()) {
    new Notification({
      title: 'PortalPet - 비밀번호를 다시 입력해 주세요',
      body: credentialStore.PASSWORD_UNREADABLE_MESSAGE,
    }).show();
  }
  openSetupWindow();
}
function isPasswordUnreadable(err) {
  return err instanceof credentialStore.PasswordUnreadableError;
}

// ===== 서비스 실행: 렌더러의 버튼 클릭 -> Playwright 엔진 호출 =====
ipcMain.handle('launch-service', async (_evt, serviceKey, regionInput) => {
  const config = credentialStore.loadConfig();
  const autoLogin = config.autoLogin !== false; // 기본값: 자동 로그인 켜짐
  if (autoLogin && !config.encryptedPasswordBase64) {
    return { ok: false, error: 'not-configured' };
  }
  const subdomain = REGIONS[regionInput] || regionInput; // 지역명(예: "경기") 또는 서브도메인 직접 입력 모두 허용
  // "자동 로그인"을 꺼둔 경우 password를 null로 넘긴다 - loginEngine이 자동 입력 없이 사용자가
  // 인증서 창에 직접 입력할 때까지 기다려준다.
  let password = null;
  if (autoLogin && config.encryptedPasswordBase64) {
    try {
      password = credentialStore.decryptPassword(config.encryptedPasswordBase64);
    } catch (err) {
      if (!isPasswordUnreadable(err)) throw err;
      handlePasswordUnreadable(err, { force: true });
      return { ok: false, error: err.message };
    }
  }

  try {
    const result = await loginEngine.launchService(serviceKey, subdomain, password, config.browserProfile || null, config.browserChannel || 'chrome', {
      minimizeMessengerOnLaunch: config.minimizeMessengerOnLaunch !== false,
      neisRoleLabel: resolveNeisRoleLabel(config),
      certUserName: config.certUserName || '',
      popupAutoCloseEnabled: config.popupAutoCloseEnabled !== false,
    });
    return result;
  } catch (err) {
    console.error('[PortalPet] launch-service failed:', err);
    return { ok: false, error: toUserFacingError(err) };
  }
});

// autoStartOnLogin은 config.json이 아니라 OS 자체 설정(app.getLoginItemSettings)이라 여기서
// 합쳐서 내려준다 - 설정 창이 매번 최신 상태를 그대로 보여줄 수 있도록.
ipcMain.handle('get-config', () => ({
  ...credentialStore.loadConfig(),
  autoStartOnLogin: getAutoStartOnLogin(),
}));

// 설정 창 "화면" 탭에서 캐릭터 이미지(평상시/드래그할 때/오래 안 쓸 때)를 고를 때 쓰는 파일
// 선택 창. 고른 파일을 앱 데이터 폴더로 복사해두고 그 경로를 돌려준다 - 저장(save-setup)은
// 이 경로를 config.json에 넣기만 하면 된다.
ipcMain.handle('choose-character-image', async (evt, poseKey) => {
  if (!CHARACTER_IMAGE_POSES.includes(poseKey)) return { ok: false };
  const parentWin = BrowserWindow.fromWebContents(evt.sender);
  const { canceled, filePaths } = await dialog.showOpenDialog(parentWin, {
    title: '캐릭터 이미지 선택 (배경이 투명한 PNG 권장)',
    properties: ['openFile'],
    filters: [{ name: '이미지', extensions: ['png', 'gif', 'webp', 'jpg', 'jpeg'] }],
  });
  if (canceled || !filePaths[0]) return { ok: false };
  const src = filePaths[0];
  fs.mkdirSync(CHARACTER_IMAGES_DIR, { recursive: true });
  const dest = path.join(CHARACTER_IMAGES_DIR, `${poseKey}-${Date.now()}${path.extname(src).toLowerCase()}`);
  fs.copyFileSync(src, dest);
  return { ok: true, path: dest };
});

ipcMain.handle('toggle-panel', () => togglePanel());
// 메뉴 하단의 톱니 아이콘에서 설정 창을 바로 열 수 있도록(트레이 메뉴를 거치지 않고).
ipcMain.handle('open-setup-window', () => openSetupWindow());
ipcMain.handle('open-external', (_evt, url) => shell.openExternal(url));
ipcMain.handle('open-custom-link', (_evt, link) => openCustomLink(link));
// 설정 창의 자주 가는 사이트 "열 브라우저" 선택지 - 설치된 크롬/엣지의 프로필 목록.
ipcMain.handle('list-link-browser-profiles', () =>
  ['chrome', 'msedge']
    .filter((channel) => findBrowserExecutable(channel))
    .flatMap((channel) => listBrowserProfiles(channel).map((p) => ({ channel, folder: p.folder, name: p.name })))
);

// ===== 프로그램 정보 창용 =====
ipcMain.handle('get-app-version', () => app.getVersion());
// 정보 창에서 버튼을 눌러 확인하는 경우 - 사용자가 직접 누른 것이므로 결과(최신/오류)도 항상 알려준다.
ipcMain.handle('check-for-updates', (evt) => checkForUpdates(true, BrowserWindow.fromWebContents(evt.sender)));

// ===== 드래그로 펫 위치 이동 =====
// 렌더러가 mousemove마다 스크린 좌표 델타(dx, dy)를 보내면 그만큼 창을 옮긴다. frame:false라
// -webkit-app-region: drag를 못 쓰는(클릭 토글과 충돌) 대신 직접 구현. 드래그 중엔 미니모드의
// 가장자리 자동 이동과 겹치지 않도록 미니모드를 잠시 꺼둔다.
ipcMain.on('move-pet-by', (_evt, dx, dy) => {
  if (!win || win.isDestroyed()) return;
  if (isMiniMode) exitMiniMode();
  const b = win.getBounds();
  win.setBounds({ ...b, x: Math.round(b.x + dx), y: Math.round(b.y + dy) });
  // 펼친 상태에서 끌어 옮기면 캐릭터가 지금 보이는 자리(창 왼쪽 위)를 접을 때 돌아갈 자리로 삼는다.
  if (petAnchor) petAnchor = { x: Math.round(b.x + dx), y: Math.round(b.y + dy) };
  savePetPositionSoon({ x: Math.round(b.x + dx), y: Math.round(b.y + dy) });
});

// ===== 최초 설정(지역 + 인증서 비밀번호) =====
function openSetupWindow() {
  if (setupWin) { setupWin.focus(); return; }
  // (수정) 항목이 많아서 한 화면에 다 몰아두면 복잡하다는 사용자 피드백 - 계정/브라우저/화면/
  // 자동확인/시작 5개 탭으로 나눴다. 탭당 내용이 이전 단일 목록보다 짧아져 세로 폭을 줄였다
  // (탭 내부 콘텐츠는 자체 스크롤 영역이라 이 높이를 넘어도 잘리지 않는다).
  setupWin = new BrowserWindow({
    width: 460, height: 620, resizable: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true },
  });
  setupWin.setMenuBarVisibility(false);
  setupWin.loadFile(path.join(__dirname, 'renderer', 'setup.html'));
  setupWin.on('closed', () => { setupWin = null; });
}

// ===== 프로그램 정보(버전 / 새 버전 확인 / 문의) =====
function openAboutWindow() {
  if (aboutWin) { aboutWin.focus(); return; }
  aboutWin = new BrowserWindow({
    width: 360, height: 320, resizable: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true },
  });
  aboutWin.setMenuBarVisibility(false);
  aboutWin.loadFile(path.join(__dirname, 'renderer', 'about.html'));
  aboutWin.on('closed', () => { aboutWin = null; });
}

// 예전엔 GitHub Releases API로 최신 버전만 확인하고, 새 버전이 있으면 다운로드 링크를 열어준
// 뒤 설치는 사용자가 직접 했다(수동 다운로드+실행). electron-updater로 바꿔서 확인→다운로드→
// 설치까지 자동화한다 - package.json build.publish(GitHub, releaseType: 'release')를 그대로
// 재사용하므로 배포 설정은 추가로 손댈 게 없다.
autoUpdater.autoDownload = false; // 사용자에게 먼저 물어보고 다운로드(무단으로 큰 파일 받지 않도록)
autoUpdater.autoInstallOnAppQuit = true; // 다운로드는 해뒀는데 "나중에"를 고른 경우, 다음 종료 시 자동 설치

// 이벤트가 전역이라(체크할 때마다 리스너를 새로 달면 중복 호출됨) 마지막으로 확인을 요청한
// 컨텍스트만 기억해뒀다가 이벤트 핸들러에서 그 컨텍스트 기준으로 대화상자를 띄운다.
let updateCheckContext = { showResultDialog: false, parentWindow: null };
function showUpdateBox(opts) {
  const { parentWindow } = updateCheckContext;
  return (parentWindow && !parentWindow.isDestroyed())
    ? dialog.showMessageBox(parentWindow, opts)
    : dialog.showMessageBox(opts);
}

autoUpdater.on('error', (err) => {
  console.error('[PortalPet] 새 버전 확인/다운로드 오류:', err);
  if (updateCheckContext.showResultDialog) {
    showUpdateBox({
      type: 'error',
      title: '새 버전 확인 실패',
      message: '새 버전을 확인하거나 내려받지 못했습니다. 인터넷 연결을 확인해 주세요.',
      detail: err.message || String(err),
      buttons: ['릴리즈 페이지 열기', '닫기'],
      defaultId: 1,
      cancelId: 1,
    }).then(({ response }) => { if (response === 0) shell.openExternal(RELEASES_URL); });
  }
});

autoUpdater.on('update-not-available', () => {
  console.log('[PortalPet] 최신 버전 사용 중 (현재:', app.getVersion(), ')');
  if (updateCheckContext.showResultDialog) {
    showUpdateBox({
      type: 'info',
      title: '최신 버전입니다',
      message: `현재 최신 버전(v${app.getVersion()})을 사용 중입니다.`,
    });
  }
});

autoUpdater.on('update-available', (info) => {
  console.log('[PortalPet] 새 버전 발견:', info.version);
  showUpdateBox({
    type: 'info',
    title: '새 버전이 있습니다',
    message: `새 버전 v${info.version}이(가) 있습니다 (현재: v${app.getVersion()}).`,
    detail: '지금 내려받으시겠습니까? 완료되면 설치 시점을 다시 물어봅니다.',
    buttons: ['다운로드', '나중에'],
    defaultId: 0,
    cancelId: 1,
  }).then(({ response }) => {
    if (response === 0) autoUpdater.downloadUpdate();
  });
});

autoUpdater.on('download-progress', (progress) => {
  console.log(`[PortalPet] 새 버전 다운로드 중... ${Math.round(progress.percent)}%`);
});

autoUpdater.on('update-downloaded', (info) => {
  console.log('[PortalPet] 새 버전 다운로드 완료:', info.version);
  showUpdateBox({
    type: 'info',
    title: '설치 준비 완료',
    message: `새 버전 v${info.version} 설치 준비가 끝났습니다. 지금 재시작해서 설치할까요?`,
    detail: '"나중에"를 고르면 다음에 프로그램을 종료할 때 자동으로 설치됩니다.',
    buttons: ['지금 재시작', '나중에'],
    defaultId: 0,
    cancelId: 1,
  }).then(({ response }) => {
    if (response === 0) autoUpdater.quitAndInstall();
  });
});

/**
 * 새 버전 확인. showResultDialog가 true면(사용자가 직접 버튼/메뉴를 눌러서 확인한 경우)
 * "최신 버전입니다"/오류도 대화상자로 알려주고, false면(추후 자동 백그라운드 확인용) 새
 * 버전이 있을 때만 알린다. 개발 모드(npm start)는 배포 채널 메타파일(app-update.yml)이 없어
 * electron-updater가 항상 오류를 내므로, 그 경우엔 확인 자체를 건너뛰고 안내만 한다.
 */
async function checkForUpdates(showResultDialog = false, parentWindow = null) {
  updateCheckContext = { showResultDialog, parentWindow };
  if (!app.isPackaged) {
    console.log('[PortalPet] 개발 모드에서는 새 버전 확인을 건너뜀(배포판에서만 동작)');
    if (showResultDialog) {
      await showUpdateBox({
        type: 'info',
        title: '개발 모드',
        message: '개발 모드(npm start)에서는 새 버전 확인을 지원하지 않습니다. 배포판(설치된 exe)에서 확인해 주세요.',
      });
    }
    return;
  }
  try {
    await autoUpdater.checkForUpdates();
  } catch (err) {
    // 대부분의 오류는 위 'error' 이벤트로 이미 처리되지만, checkForUpdates() 자체가 던지는
    // 경우(네트워크 즉시 실패 등)를 대비해 한 번 더 잡아둔다.
    console.error('[PortalPet] 새 버전 확인 실패:', err);
  }
}

/**
 * (신규, 사용자 재현: 시작 시 자동 확인이 net::ERR_TIMED_OUT로 조용히 실패해서 새 버전이 있었는데도
 * 아무 알림도 못 받음) 앱을 막 켰을 때는 네트워크가 아직 완전히 붙지 않았을 수 있다 - 시작 시
 * 조용한(showResultDialog:false) 확인이 오류로 끝나면 30초 뒤 딱 한 번만 더 조용히 재시도한다.
 * 성공(최신/새 버전 발견)하면 그걸로 끝, 재시도까지 또 실패하면 그때는 정말 포기하고 로그만 남긴다
 * (매번 팝업을 띄우면 사소한 네트워크 문제로도 계속 거슬리므로 여전히 조용히 처리).
 */
function checkForUpdatesOnStartup() {
  const onError = () => { cleanup(); scheduleRetry(); };
  const onSettled = () => cleanup();
  function cleanup() {
    autoUpdater.removeListener('error', onError);
    autoUpdater.removeListener('update-available', onSettled);
    autoUpdater.removeListener('update-not-available', onSettled);
  }
  function scheduleRetry() {
    console.log('[PortalPet] 시작 시 새 버전 확인 실패 - 30초 후 한 번 더 조용히 재시도');
    setTimeout(() => {
      checkForUpdates(false).catch((e) => console.error('[PortalPet] 시작 시 새 버전 확인 재시도 실패(non-fatal):', e));
    }, 30000);
  }
  autoUpdater.once('error', onError);
  autoUpdater.once('update-available', onSettled);
  autoUpdater.once('update-not-available', onSettled);
  checkForUpdates(false).catch((e) => console.error('[PortalPet] 시작 시 새 버전 확인 실패(non-fatal):', e));
}

// (신규, 사용자 요청) 나이스 출결관리 등에서 쓸 상단 "역할" 탭 이름은 학교/선생님마다 다를 수
// 있어(부서장(교무기획부)처럼 특정 부서명이 붙기도 함) 설정에서 고르게 한다. 흔한 것(학급담임/
// 부서장) + 직접입력을 지원한다. 교과담임/교과전담/전담/동아리담임은 라디오 옵션에서 제외
// (사용자 요청 - 필요하면 "직접입력"으로 커버). "부서장"만 저장해도 switchNeisRole이 startsWith로
// 매칭하므로 실제 탭이 "부서장(교무기획부)"여도 그대로 찾아진다.
function resolveNeisRoleLabel(config) {
  if (config.neisRoleMode === 'custom') {
    return (config.neisRoleCustomText || '').trim() || '학급담임';
  }
  return config.neisRoleMode || '학급담임';
}

// 사용자가 입력한 자주 가는 사이트 목록을 정리한다: 이름/주소 둘 다 있는 항목만, 앞뒤 공백
// 제거, 프로토콜 없이 입력했으면(예: "naver.com") https://를 붙여준다.
function sanitizeCustomLinks(customLinks) {
  if (!Array.isArray(customLinks)) return [];
  return customLinks
    .map((l) => ({ label: String(l?.label || '').trim(), url: String(l?.url || '').trim(), opener: sanitizeLinkOpener(l?.opener) }))
    .filter((l) => l.label && l.url)
    .map((l) => ({
      label: l.label,
      url: /^https?:\/\//i.test(l.url) ? l.url : `https://${l.url}`,
      ...(l.opener ? { opener: l.opener } : {}), // 없으면 기본 브라우저로 연다(예전 저장값과 동일)
    }));
}

// (신규, 사용자 요청: 자주 가는 사이트를 원하는 브라우저 프로필로 열기) opener는
// { channel: 'chrome' | 'msedge', folder: 'Default' | 'Profile 1' ... } - 그 외 값은 버린다.
function sanitizeLinkOpener(opener) {
  if (!opener || typeof opener !== 'object') return null;
  const channel = opener.channel === 'msedge' ? 'msedge' : opener.channel === 'chrome' ? 'chrome' : null;
  const folder = typeof opener.folder === 'string' ? opener.folder.trim() : '';
  if (!channel || !folder || /[\\/"]/.test(folder)) return null;
  return { channel, folder };
}

// 자주 가는 사이트 버튼 클릭 - 지정한 프로필이 있으면 그 브라우저 실행 파일에 --profile-directory를
// 넘겨 연다(그 프로필 창이 이미 열려 있으면 새 탭, 아니면 새 창). 자동화가 아니라 단순 실행이라
// 크롬 136+의 원격 디버깅 제한과 무관하다. 실행 파일이나 프로필을 못 찾으면 기본 브라우저로 연다.
function openCustomLink(link) {
  const url = String(link?.url || '');
  if (!/^https?:\/\//i.test(url)) return false;
  const opener = sanitizeLinkOpener(link?.opener);
  if (opener) {
    const exe = findBrowserExecutable(opener.channel);
    const profileExists = listBrowserProfiles(opener.channel).some((p) => p.folder === opener.folder);
    if (exe && profileExists) {
      try {
        const child = spawn(exe, [`--profile-directory=${opener.folder}`, url], { detached: true, stdio: 'ignore' });
        child.on('error', (e) => {
          console.error('[PortalPet] 자주 가는 사이트 - 브라우저 실행 실패, 기본 브라우저로 엶:', e.message);
          shell.openExternal(url);
        });
        child.unref();
        return true;
      } catch (e) {
        console.error('[PortalPet] 자주 가는 사이트 - 브라우저 실행 실패, 기본 브라우저로 엶:', e.message);
      }
    } else {
      console.log(`[PortalPet] 자주 가는 사이트 - ${opener.channel} 실행 파일 또는 프로필 "${opener.folder}"을 못 찾아 기본 브라우저로 엶`);
    }
  }
  shell.openExternal(url);
  return true;
}

// choose-character-image가 돌려준 경로(우리 앱 데이터 폴더 안)만 신뢰한다 - 그 외 값(오래된
// 렌더러/조작된 값 등)은 빈 문자열로 되돌려 "기본 이미지 사용"으로 처리한다.
function sanitizeCharacterImages(characterImages) {
  const result = {};
  for (const pose of CHARACTER_IMAGE_POSES) {
    const value = characterImages && typeof characterImages === 'object' ? characterImages[pose] : '';
    const normalized = typeof value === 'string' ? value : '';
    result[pose] = normalized && path.dirname(normalized) === CHARACTER_IMAGES_DIR ? normalized : '';
  }
  return result;
}

// (신규, 사용자 요청) 캐릭터 메뉴에서 개별적으로 숨길 수 있는 하위 메뉴 key 전체 목록 -
// renderer.js의 COLUMNS와 항목이 동일해야 한다(거기서 실제 버튼을 만든다). 여기서는 설정
// 창이 보낸 값 중 이 목록에 없는 값(오래된 렌더러/조작된 값)을 걸러내는 용도로만 쓴다.
const TOGGLEABLE_MENU_KEYS = [
  'bokmu', 'trip', 'neis_approval', 'neis_attendance', 'neis_field_trip_apply', 'neis_field_trip_report',
  'giahn', 'pumui', 'edufine_approval',
  'gone_ai', 'gone_schedule', 'edmgr_approval',
  'staff_home', 'edasan', 'ginsight', 'hicoaching',
];
function sanitizeHiddenMenuItems(hiddenMenuItems) {
  if (!Array.isArray(hiddenMenuItems)) return [];
  return hiddenMenuItems.filter((k) => TOGGLEABLE_MENU_KEYS.includes(k));
}

// (신규, 사용자 요청) 체험신청서/체험보고서 자동 확인 시각(예: "08:50")을 "HH:MM" 문자열로
// 저장/파싱한다 - <input type="time"> 값 그대로다. 형식이 안 맞으면(오래된 렌더러/조작된 값
// 등) null을 돌려줘 호출 쪽에서 기존 값이나 기본값으로 되돌리게 한다.
function parseHHMM(value) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value || '').trim());
  return m ? { hour: Number(m[1]), minute: Number(m[2]) } : null;
}

ipcMain.handle('save-setup', (_evt, {
  region, subdomain, password, browserProfile, browserChannel, autoLaunchMessenger, autoLaunchSchedule,
  customLinks, autoLogin, panelOpacity, dashboardAutoRefresh, dashboardRefreshMinutes,
  fieldTripCheckTime1, fieldTripCheckTime2,
  fieldTripApplyAutoRefresh, fieldTripReportAutoRefresh,
  panelAutoCloseEnabled, panelAutoCloseSeconds, autoStartOnLogin, minimizeMessengerOnLaunch,
  neisRoleMode, neisRoleCustomText, certUserName, hiddenMenuItems, popupAutoCloseEnabled, uiTheme,
  characterImages, keepPortalSession,
}) => {
  // config.json이 아니라 OS 자체 설정이라 별도로 처리(트레이 메뉴 체크박스와 동일한 함수 재사용).
  setAutoStartOnLogin(!!autoStartOnLogin);
  // 트레이 메뉴의 체크 표시는 메뉴를 새로 만들 때만 갱신되므로, 설정 창에서 바꾼 값을
  // 트레이 메뉴에도 바로 반영되게 다시 그린다.
  refreshTrayMenu();

  const previous = credentialStore.loadConfig();
  // 비밀번호 칸을 비워두고 저장하면(지역/프로필만 바꾸는 경우) 기존 저장값을 그대로 둔다.
  const encryptedPasswordBase64 = password
    ? credentialStore.encryptPassword(password)
    : previous.encryptedPasswordBase64 || '';

  // 슬라이더 값(숫자)이 아니거나 범위를 벗어나면 기존 값(또는 기본값)으로 되돌린다.
  const parsedOpacity = Number(panelOpacity);
  const safeOpacity = Number.isFinite(parsedOpacity)
    ? Math.min(1, Math.max(0.2, parsedOpacity))
    : (previous.panelOpacity ?? 0.92);

  // 확인 주기(분) - 너무 짧으면(예: 0, 음수) 매크로처럼 계속 브라우저를 띄우게 되니 최소 1분으로 막는다.
  const parsedMinutes = Number(dashboardRefreshMinutes);
  const safeMinutes = Number.isFinite(parsedMinutes)
    ? Math.max(1, Math.min(120, Math.round(parsedMinutes)))
    : (previous.dashboardRefreshMinutes ?? 5);

  // 체험신청서/체험보고서 확인 시각("HH:MM") - 형식이 안 맞으면 기존 값이나 기본값(08:50/15:00)으로.
  const safeFieldTripCheckTime1 = parseHHMM(fieldTripCheckTime1) ? fieldTripCheckTime1 : (previous.fieldTripCheckTime1 ?? '08:50');
  const safeFieldTripCheckTime2 = parseHHMM(fieldTripCheckTime2) ? fieldTripCheckTime2 : (previous.fieldTripCheckTime2 ?? '15:00');

  // 메뉴 자동 닫힘 시간(초) - 너무 짧으면(예: 0, 음수) 펼치자마자 닫혀버리니 최소 1초로 막는다.
  const parsedAutoCloseSeconds = Number(panelAutoCloseSeconds);
  const safeAutoCloseSeconds = Number.isFinite(parsedAutoCloseSeconds)
    ? Math.max(1, Math.min(600, Math.round(parsedAutoCloseSeconds)))
    : (previous.panelAutoCloseSeconds ?? 10);

  // 라디오로 받은 값이 아니면(오래된 렌더러/조작된 값 등) 기본값으로 되돌린다. 교과담임/
  // 동아리담임은 사용자 요청으로 라디오 옵션에서 뺐다 - 필요하면 "직접입력"으로 커버.
  const safeNeisRoleMode = ['학급담임', '부서장', 'custom'].includes(neisRoleMode)
    ? neisRoleMode
    : (previous.neisRoleMode ?? '학급담임');

  const safeCharacterImages = sanitizeCharacterImages(characterImages);
  // 이전에 쓰던 커스텀 이미지가 이번에 바뀌었거나 "기본으로" 되돌려졌으면, 더는 참조되지 않는
  // 파일이 앱 데이터 폴더에 계속 쌓이지 않도록 지운다.
  for (const pose of CHARACTER_IMAGE_POSES) {
    const oldPath = previous.characterImages?.[pose];
    if (oldPath && oldPath !== safeCharacterImages[pose] && path.dirname(oldPath) === CHARACTER_IMAGES_DIR) {
      try { fs.unlinkSync(oldPath); } catch { /* 이미 없으면 무시 */ }
    }
  }

  const config = {
    region,
    subdomain: subdomain || REGIONS[region] || '',
    encryptedPasswordBase64,
    // (수정) 크롬 136+는 기본 User Data 폴더에서 자동화를 막아 평소 쓰던 프로필로는 동작하지 않는다 -
    // 항상 PortalPet 전용 프로필(null)로 저장한다(migrateBrowserProfileToDedicated 참고).
    browserProfile: null,
    browserChannel: browserChannel === 'msedge' ? 'msedge' : 'chrome', // 어떤 설치된 브라우저(크롬/엣지)를 쓸지
    autoLaunchMessenger: !!autoLaunchMessenger,
    autoLaunchSchedule: !!autoLaunchSchedule,
    minimizeMessengerOnLaunch: minimizeMessengerOnLaunch !== false, // 기본값 true - 메신저 실행 시 자동으로 최소화할지
    customLinks: sanitizeCustomLinks(customLinks),
    autoLogin: autoLogin !== false, // 기본값 true - 명시적으로 false를 보낼 때만 수동 입력 모드
    panelOpacity: safeOpacity, // 메뉴(펼침 패널) 배경 투명도, 0.2~1
    dashboardAutoRefresh: dashboardAutoRefresh !== false, // 기본값 true - 나이스/K-에듀파인 결재 현황 자동 확인
    dashboardRefreshMinutes: safeMinutes, // 기본값 5분
    fieldTripCheckTime1: safeFieldTripCheckTime1, // 체험신청서/체험보고서 확인 시각 1(기본 08:50)
    fieldTripCheckTime2: safeFieldTripCheckTime2, // 체험신청서/체험보고서 확인 시각 2(기본 15:00)
    fieldTripApplyAutoRefresh: !!fieldTripApplyAutoRefresh, // 기본값 false - 교외체험학습신청서관리 접수대기/미상신 자동 확인(위 두 시각에만)
    fieldTripReportAutoRefresh: !!fieldTripReportAutoRefresh, // 기본값 false - 교외체험학습보고서관리 접수대기/미상신 자동 확인(위 두 시각에만)
    panelAutoCloseEnabled: !!panelAutoCloseEnabled, // 기본값 false - 메뉴를 일정 시간 뒤 자동으로 접을지
    panelAutoCloseSeconds: safeAutoCloseSeconds, // 자동으로 접히기까지 걸리는 시간(초)
    neisRoleMode: safeNeisRoleMode, // '학급담임' | '부서장' | 'custom'
    neisRoleCustomText: String(neisRoleCustomText || '').trim(), // neisRoleMode가 'custom'일 때의 역할 탭 이름
    certUserName: String(certUserName || '').trim(), // 인증서가 여러 개일 때 선택할 인증서의 "사용자" 이름
    hiddenMenuItems: sanitizeHiddenMenuItems(hiddenMenuItems), // 메뉴 패널에서 숨길 하위 메뉴 key 목록
    // (신규, 사용자 재현: K-에듀파인 게시판 첨부파일 다운로드가 안 됨 - 원인 진단용 옵션)
    // 나이스/K-에듀파인 공지 팝업을 자동으로 감지해 닫아주는 기능. 기본값 true(켜짐) - 끄면
    // 공지 팝업이 화면을 가려도 사용자가 직접 닫아야 하지만, 자동 닫기 로직이 다른 화면 요소를
    // 잘못 건드릴 가능성 자체를 완전히 차단할 수 있다.
    popupAutoCloseEnabled: popupAutoCloseEnabled !== false,
    // (신규, 사용자 요청) 업무포털 "세션 시간 초기화" 버튼을 주기적으로 눌러 세션이 끊기지 않게 함.
    // 기관의 유휴 로그아웃을 우회하는 효과가 있어 기본값 false(꺼짐) - 명시적으로 켠 경우만 동작.
    keepPortalSession: !!keepPortalSession,
    uiTheme: uiTheme === 'dark' ? 'dark' : 'light', // 화면 테마(라이트/다크) - 설정 창/정보 창/캐릭터 메뉴 모두 이 값을 따른다.
    characterImages: safeCharacterImages, // 사용자가 올린 캐릭터 이미지(평상시/드래그할 때/오래 안 쓸 때) - 비어있으면 기본 호랑이 이미지 사용
    petPosition: previous.petPosition ?? null, // 설정 창 항목이 아니라 드래그로 저장되는 값 - 설정 저장 때 지워지지 않게 유지
  };
  credentialStore.saveConfig(config);
  if (setupWin) setupWin.close();
  // 펫 패널이 자주 가는 사이트 목록 등 바뀐 설정을 바로 반영하도록 알림.
  if (win && !win.isDestroyed()) win.webContents.send('config-updated');
  scheduleDashboardRefresh(); // 주기/on-off가 바뀌었을 수 있으니 즉시 재적용
  scheduleSessionKeepAlive();
  scheduleFieldTripApplyRefresh();
  scheduleFieldTripReportRefresh();
  return { ok: true };
});

// 저장된 인증서 비밀번호만 따로 삭제한다("자동 로그인" 끄고 매번 직접 입력하고 싶을 때 등).
// 지역/자주 가는 사이트 등 나머지 설정은 그대로 둔다.
ipcMain.handle('delete-password', () => {
  const config = credentialStore.loadConfig();
  config.encryptedPasswordBase64 = '';
  credentialStore.saveConfig(config);
  if (win && !win.isDestroyed()) win.webContents.send('config-updated');
  return { ok: true };
});

// Windows 로그인 시 자동 실행(시작프로그램)으로 뜬 경우, G-ONE '메신저' 자동 실행이 브리지
// 페이지를 거쳐 결국 여는 건 별도의 네이티브 Brity 메신저 앱이다(brityaltsso:// 프로토콜).
// 그런데 Brity 메신저 자신도 보통 Windows 시작프로그램으로 같이 등록돼 있어서, 부팅 직후에는
// 아직 그 앱이 초기화(백그라운드 서비스/네트워크 연결) 중일 수 있다 - 이 경우 프로토콜 핸드오프를
// 받아줄 준비가 안 돼 있어 로그인이 조용히 실패한다(실측 확인: 개발 모드로 부팅 한참 뒤에 수동
// 실행하면 항상 되는데, exe 설치 후 재부팅 시 자동 실행으로 뜨면 메신저만 안 됨). 컴퓨터가 켜진
// 지 얼마 안 됐으면(os.uptime()) 다른 시작프로그램들이 자리잡을 시간을 벌어준다.
const BOOT_SETTLE_MS = 90 * 1000;
async function waitForSystemToSettleIfJustBooted() {
  const uptimeMs = os.uptime() * 1000;
  if (uptimeMs >= BOOT_SETTLE_MS) return;
  const remainingMs = BOOT_SETTLE_MS - uptimeMs;
  console.log(`[PortalPet] 부팅 직후로 보임(uptime ${Math.round(uptimeMs / 1000)}초) - Brity 메신저 등 다른 시작프로그램이 준비될 시간을 벌기 위해 ${Math.round(remainingMs / 1000)}초 대기`);
  await new Promise((resolve) => setTimeout(resolve, remainingMs));
}

// (신규, 사용자 로그 2026-10-06 부팅 후 자동 실행: G-ONE 첫 진입이 chrome-error://chromewebdata/로
// 끝나고 K-에듀파인/나이스 현황도 비어 있었음) 부팅 직후엔 uptime이 지나도 네트워크/사내 SSO 서버에
// 아직 닿지 않을 수 있다. 자동 실행 전에 포털과 G-ONE 호스트에 실제로 TCP/TLS 연결이 되는지 짧게
// 확인하고, 안 되면 최대 maxWaitMs까지 기다린다(끝내 안 돼도 어차피 시도는 한다 - 막지 않는다).
function canReachHost(host, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const req = require('node:https').request(
      { host, method: 'HEAD', path: '/', timeout: timeoutMs },
      (res) => { res.resume(); resolve(true); }
    );
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
    req.end();
  });
}

async function waitForNetworkReady(hosts, maxWaitMs = 90000) {
  const startedAt = Date.now();
  let loggedWaiting = false;
  for (;;) {
    const results = await Promise.all(hosts.map((h) => canReachHost(h)));
    if (results.every(Boolean)) {
      if (loggedWaiting) console.log(`[PortalPet] 네트워크 준비됨(${Math.round((Date.now() - startedAt) / 1000)}초 대기)`);
      return true;
    }
    if (Date.now() - startedAt >= maxWaitMs) {
      console.log(`[PortalPet] 네트워크 준비 대기 시간 초과(${hosts.filter((_, i) => !results[i]).join(', ')} 접속 불가) - 그대로 진행`);
      return false;
    }
    if (!loggedWaiting) {
      console.log(`[PortalPet] 접속 확인 실패(${hosts.filter((_, i) => !results[i]).join(', ')}) - 네트워크 준비를 기다리는 중...`);
      loggedWaiting = true;
    }
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
}

// ===== 프로그램 실행 시 자동 실행(메신저/일정) =====
// 사용자 설정(체크박스)에 따라 앱이 뜰 때 자동으로 G-ONE 메신저 로그인/일정 페이지를 띄워둔다.
// "메신저 자동 실행"만 체크: 메신저만. "일정 자동 실행"만 체크: 일정만. 둘 다 체크: 메신저
// 로그인부터 한 뒤 이어서 일정 페이지를 띄운다(요청하신 순서) - 어차피 gone_schedule은
// launchService 안에서 "이미 G-ONE에 있으면 포털 재방문 생략" 로직 덕분에 바로 이어진다.
async function runStartupAutoLaunch(isRetry = false) {
  const config = credentialStore.loadConfig();
  if (!config.autoLaunchMessenger && !config.autoLaunchSchedule) return;
  if (!(config.subdomain || config.region)) {
    console.log('[PortalPet] 자동 실행 체크됨 - 그러나 지역이 아직 설정되지 않아 건너뜀');
    return;
  }
  const autoLogin = config.autoLogin !== false;
  if (autoLogin && !config.encryptedPasswordBase64) {
    console.log('[PortalPet] 자동 실행 체크됨 - 그러나 비밀번호가 아직 설정되지 않아 건너뜀');
    return;
  }
  await waitForSystemToSettleIfJustBooted();
  const subdomain = REGIONS[config.region] || config.subdomain;
  const hostOf = (u) => { try { return new URL(u).hostname; } catch { return null; } };
  await waitForNetworkReady([hostOf(buildPortalUrl(subdomain)), hostOf(GONE_URL_BY_SUBDOMAIN[subdomain])].filter(Boolean));
  // (신규, 사용자 재현: 부팅 시 인증서 보안프로그램 재설치로 로그인 실패) AnySign/Delfino/Veraport 등이
  // 업데이트·재설치 중이면 끝날 때까지 기다린 뒤 시작한다(최대 2분, 끝내 안 끝나도 진행).
  await certAgentWatch.waitForCertAgentsSettled();
  // 자동 로그인이 꺼져 있으면 password를 null로 넘겨 - launchService가 인증서 창에서
  // 사용자의 수동 입력을 기다린다(자동 실행은 되지만 로그인만 직접 하게 됨).
  let password = null;
  if (autoLogin && config.encryptedPasswordBase64) {
    try {
      password = credentialStore.decryptPassword(config.encryptedPasswordBase64);
    } catch (err) {
      if (!isPasswordUnreadable(err)) throw err;
      handlePasswordUnreadable(err);
      return;
    }
  }

  const launchOptions = {
    minimizeMessengerOnLaunch: config.minimizeMessengerOnLaunch !== false,
    neisRoleLabel: resolveNeisRoleLabel(config),
    certUserName: config.certUserName || '',
    popupAutoCloseEnabled: config.popupAutoCloseEnabled !== false,
  };
  let loginFailed = false;
  const launch = (serviceKey, extraOptions = {}) => loginEngine.launchService(
    serviceKey, subdomain, password, config.browserProfile || null, config.browserChannel || 'chrome', { ...launchOptions, ...extraOptions }
  );
  // 자동 로그인이 끝내 실패했을 때의 보조 수단: password를 null로 넘겨 인증서 창에서 사용자가
  // 직접 입력하게 한다(autoLogin 꺼짐 모드와 같은 경로).
  const launchManual = (serviceKey) => loginEngine.launchService(
    serviceKey, subdomain, null, config.browserProfile || null, config.browserChannel || 'chrome', launchOptions
  );

  // (성능 수정, 사용자 요청: "모든 로딩이 끝날 때까지 너무 오래 걸림") 예전엔 메신저 실행 뒤
  // verifyBrityMessengerLaunchOutcome(최대 15초) + 재시도 대기(5초) + 재실행 + 재확인까지 전부 끝난
  // 뒤에야 일정 열기와 결재 현황 확인이 시작됐다(실측 로그 2026-09-29: 약 60초 중 36초가 브라우저를
  // 쓰지 않는 메신저 확인 대기). 확인은 OS 프로세스/로그만 보므로 브라우저 작업과 겹쳐도 안전하다 -
  // 메신저는 실행만 기다리고, 성공 여부 확인과 재시도는 백그라운드로 돌린다. 재시도의 launchService는
  // 여전히 loginEngine의 순차 큐를 타므로 브라우저 작업끼리 동시에 실행되지는 않는다.
  if (config.autoLaunchMessenger) {
    const attemptStartedAt = new Date();
    let launched = false;
    try {
      console.log('[PortalPet] 시작 시 자동 실행: gone_msg');
      await launch('gone_msg');
      launched = true;
    } catch (err) {
      loginFailed = true;
      // launchService 자체가 던진 에러는 재시도해도 같은 이유로 또 실패할 가능성이 높음
      console.error('[PortalPet] 자동 실행(gone_msg) 실패:', err);
    }
    if (launched) {
      verifyMessengerAndRetryInBackground(launch, attemptStartedAt, launchManual).catch((err) =>
        console.error('[PortalPet] 메신저 로그인 확인/재시도 중 오류:', err)
      );
    }
  }

  if (config.autoLaunchSchedule) {
    try {
      console.log('[PortalPet] 시작 시 자동 실행: gone_schedule');
      await launch('gone_schedule');
    } catch (err) {
      loginFailed = true;
      console.error('[PortalPet] 자동 실행(gone_schedule) 실패:', err);
    }
  }

  // 로그인 자체가 실패했으면(보안프로그램 문제 등) 3분 뒤 딱 한 번 전체를 다시 시도하고, 그래도
  // 안 되면 알림으로 알려 사용자가 수동으로 누를 수 있게 한다.
  if (loginFailed) {
    if (!isRetry) {
      console.log('[PortalPet] 시작 시 자동 로그인 실패 - 3분 뒤 한 번 더 전체 재시도');
      setTimeout(() => runStartupAutoLaunch(true).catch((e) => console.error('[PortalPet] 자동 실행 재시도 오류:', e)), 3 * 60 * 1000);
    } else if (Notification.isSupported()) {
      new Notification({
        title: 'PortalPet - 자동 로그인 실패',
        body: '부팅 직후 인증서 보안프로그램이 준비되지 않아 로그인하지 못했습니다. 캐릭터 메뉴에서 직접 눌러 주세요.',
      }).show();
    }
  }
}

// (신규, 사용자 재현: 부팅 후 자동 실행에서만 메신저 로그인이 조용히 실패) 메신저(gone_msg)는
// launchService가 끝나도 "브리지 탭이 정상적으로 닫혔다"만 확인할 뿐, 그 뒤에 뜨는 별개의
// 네이티브 앱(Brity 메신저)이 실제로 로그인에 성공했는지는 검증하지 않는다 - 부팅 직후에는
// 그 앱 자신이 아직 초기화 중이라 조용히 실패할 수 있다(waitForSystemToSettleIfJustBooted
// 주석 참고). verifyBrityMessengerLaunchOutcome으로 실패 신호(창이 끝내 안 뜸 / Launcher
// 중복 실행·"already running client" 로그)를 확인해서, 실패로 보일 때만 한 번 더 시도한다.
// 신호를 아예 못 잡은 경우(checked:false)는 "성공했는지 몰라서"이지 "실패를 확인해서"가
// 아니므로 재시도하지 않는다 - 이미 성공한 상태에서 재시도하면 두 경로가 동시에 SSO 티켓을
// 소모하는 그 이중 실행 레이스(launchService 안의 버그 수정 주석 참고)를 스스로 재현하게 되기
// 때문이다. runStartupAutoLaunch가 기다리지 않도록 백그라운드에서 실행된다.
// 메신저 자동 로그인이 끝내 실패했을 때: 알림을 띄우고, 클릭하면 인증서 창에서 직접 로그인하는
// 수동 모드로 메신저를 다시 연다. 알림을 놓쳤을 때를 대비해 한 번만 띄운다.
let messengerFailureNotified = false;
let manualMessengerLaunching = false;
let messengerNotification = null; // 클릭 전에 GC되지 않도록 참조 유지
function notifyMessengerLoginFailed(launchManual) {
  if (messengerFailureNotified || !Notification.isSupported()) return;
  messengerFailureNotified = true;
  const n = messengerNotification = new Notification({
    title: 'PortalPet - 메신저 로그인 실패',
    body: '메신저에 자동으로 로그인하지 못했습니다. 이 알림을 클릭하면 인증서 로그인 창을 열어 직접 로그인할 수 있어요.',
  });
  n.on('click', async () => {
    if (manualMessengerLaunching) return;
    manualMessengerLaunching = true;
    try {
      console.log('[PortalPet] 메신저 직접 로그인 시작(알림 클릭) - 인증서 창에서 사용자 입력을 기다림');
      await launchManual('gone_msg');
    } catch (err) {
      console.error('[PortalPet] 메신저 직접 로그인 실패:', err);
    } finally {
      manualMessengerLaunching = false;
    }
  });
  n.show();
}

async function verifyMessengerAndRetryInBackground(launch, firstAttemptStartedAt, launchManual) {
  const maxAttempts = 2;
  let attemptStartedAt = firstAttemptStartedAt;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (attempt > 1) {
      // 꼬인 클라이언트/Launcher를 먼저 정리해야 재시도가 새 세션으로 깨끗하게 뜬다.
      await loginEngine.killBrityMessengerProcesses();
      await new Promise((resolve) => setTimeout(resolve, 1500));
      attemptStartedAt = new Date();
      try {
        console.log(`[PortalPet] 시작 시 자동 실행: gone_msg (재시도 ${attempt}/${maxAttempts})`);
        // 재시도는 GNB 클릭만으로는 Launcher가 안 뜨는 일이 있어(2026-10-14 실측) 포털 홈에서 새
        // SSO 티켓으로 다시 진입한다.
        await launch('gone_msg', { freshMessengerLaunch: true });
      } catch (err) {
        console.error('[PortalPet] 자동 실행(gone_msg) 재시도 실패:', err);
        notifyMessengerLoginFailed(launchManual);
        return;
      }
    }

    const outcome = await loginEngine.verifyBrityMessengerLaunchOutcome({ timeoutMs: 15000, sinceTime: attemptStartedAt });
    if (!outcome.checked) {
      console.log('[PortalPet] 메신저 로그인 성공 여부를 확인할 수 없음 - 재시도하지 않고 넘어감');
      return;
    }
    // Launcher가 실제로 뜬 흔적(launcherStarted)이 없으면 창이 있어도 성공으로 보지 않는다
    // (재시도 클릭이 실행기를 못 띄웠는데 남아 있던 옛 창 때문에 "성공"으로 오판한 사례).
    // (수정, 사용자 로그 2026-10-21) 창이 떠 있고 Launcher도 시작됐다면 duplicateDetected(Launcher 2회
    // 시작 / "already running client")만으로는 실패로 보지 않는다 - 메신저는 이미 로그인된 상태였는데도,
    // 첫 시도에서는 G-ONE이 일정 로딩 때 Launcher를 한 번 더 띄워 매번 중복으로 잡혀 정상 메신저를
    // 강제 종료하고 재시도했다(재시도에서는 Launcher가 한 번만 떠서 통과). 창이 끝내 안 뜬 경우
    // (windowFound:false)나 Launcher 흔적이 없는 경우는 그대로 재시도한다.
    if (outcome.windowFound && outcome.launcherStarted) {
      console.log(`[PortalPet] 메신저 로그인 확인됨${outcome.duplicateDetected ? ' (Launcher 중복 실행 신호가 있었지만 창이 떠 있어 성공으로 봄)' : ''}`);
      return;
    }
    if (attempt < maxAttempts) {
      console.log(`[PortalPet] 메신저 로그인 실패로 보임(windowFound:${outcome.windowFound}, launcherStarted:${outcome.launcherStarted}, duplicateDetected:${outcome.duplicateDetected}) - 잠시 뒤 재시도`);
      await new Promise((resolve) => setTimeout(resolve, 5000));
    } else {
      console.log(`[PortalPet] 메신저 로그인 재시도 후에도 실패로 보임(windowFound:${outcome.windowFound}, duplicateDetected:${outcome.duplicateDetected}) - 더 이상 재시도하지 않음`);
      notifyMessengerLoginFailed(launchManual);
    }
  }
}

// ===== 나이스 미결/협조함 · K-에듀파인 결재(긴급) 자동 확인(배지) =====
// 업무포털 메인 화면 하나에서 두 수치를 동시에 읽어와(loginEngine.checkPortalDashboard) 렌더러에
// 보내면, 렌더러가 "나이스 결재"/"공문 결재" 버튼 위에 배지로 표시한다. 사용자가 지정한 주기
// (기본 5분)마다 반복 - 예전엔 사용자가 직접 버튼을 눌러야 했는데(수동), 이제 자동으로 바뀐다.
let dashboardTimer = null;

function scheduleDashboardRefresh() {
  if (dashboardTimer) { clearInterval(dashboardTimer); dashboardTimer = null; }

  const config = credentialStore.loadConfig();
  if (config.dashboardAutoRefresh === false) {
    console.log('[PortalPet] 결재 현황 자동 확인 꺼짐 - 스케줄 안 함');
    return;
  }
  if (!(config.subdomain || config.region)) return;
  // 자동 로그인이 꺼져 있으면(수동 입력 모드) 백그라운드에서 조용히 인증서 창을 띄워놓고 사용자
  // 입력을 기다리는 꼴이 되므로, 자동 로그인이 켜져 있고 비밀번호가 저장돼 있을 때만 스케줄한다.
  if (config.autoLogin === false || !config.encryptedPasswordBase64) return;

  const minutes = Math.max(1, Number(config.dashboardRefreshMinutes) || 5);
  console.log(`[PortalPet] 결재 현황 자동 확인 스케줄 설정: ${minutes}분마다`);
  dashboardTimer = setInterval(runDashboardRefresh, minutes * 60 * 1000);
  runDashboardRefresh(); // 켜자마자 한 번 바로 확인해서 배지를 채워둔다.
}

// ===== 업무포털 세션 유지 =====
// 업무포털 세션은 기본 60분이고, 끊기면 나이스/K-에듀파인/G-ONE도 함께 로그아웃된다. 포털 메인
// 탭의 공식 "세션 시간 초기화" 버튼을 10분마다 눌러 끊기지 않게 한다(loginEngine.keepPortalSessionAlive).
// 로그인/탭 열기는 하지 않으므로 포털 탭이 없거나 이미 만료됐으면 그냥 건너뛴다.
const SESSION_KEEP_ALIVE_MINUTES = 10;
let sessionKeepAliveTimer = null;

function scheduleSessionKeepAlive() {
  if (sessionKeepAliveTimer) { clearInterval(sessionKeepAliveTimer); sessionKeepAliveTimer = null; }
  const config = credentialStore.loadConfig();
  if (!config.keepPortalSession) return;
  console.log(`[PortalPet] 업무포털 세션 유지 스케줄 설정: ${SESSION_KEEP_ALIVE_MINUTES}분마다`);
  sessionKeepAliveTimer = setInterval(async () => {
    try {
      const result = await loginEngine.keepPortalSessionAlive();
      if (!result.ok) console.log(`[PortalPet] 업무포털 세션 유지 건너뜀: ${result.reason}`);
    } catch (err) {
      console.error('[PortalPet] 업무포털 세션 유지 실패(non-fatal):', err);
    }
  }, SESSION_KEEP_ALIVE_MINUTES * 60 * 1000);
}

// ===== 배지 값이 늘어나면 OS 알림 =====
// 렌더러의 DASHBOARD_BADGE_CONFIG와 같은 세 항목(나이스 미결/협조함, K-에듀파인 결재(긴급),
// 교데통 내부승인(처리))을 여기서도 추적한다. "늘어났을 때만" 알린다 - 줄어들거나 그대로면
// 이미 처리됐거나 변화가 없다는 뜻이라 알릴 필요가 없다.
const DASHBOARD_NOTIFY_CONFIG = [
  { bucket: 'neis', label: '미결/협조함', title: '나이스 결재' },
  { bucket: 'edufine', label: '결재(긴급)', title: 'K-에듀파인 공문 결재' },
  { bucket: 'edmgr', label: '내부승인(처리)', title: '교데통 내부승인 처리' },
];
// 직전 확인 결과(checkPortalDashboard의 { neis, edufine, edmgr } 형태) - 다음 확인 때 비교 기준.
let lastDashboardCounts = null;

function parseLeadingCount(rawValue) {
  const match = String(rawValue ?? '').match(/^[0-9]+/);
  return match ? parseInt(match[0], 10) : null;
}

/**
 * (수정) 앱을 막 켰을 때(lastDashboardCounts가 아직 없을 때) 바로 비교해버리면, 그 전부터
 * 밀려 있던 건까지 전부 "늘어난 것"으로 오인해 알림이 우르르 뜬다 - 그래서 최초 1회는
 * 기준값만 저장하고 알림 없이 넘어간다.
 */
function notifyDashboardIncreases(result) {
  if (!result) return;
  if (!lastDashboardCounts) {
    lastDashboardCounts = result;
    return;
  }
  for (const { bucket, label, title } of DASHBOARD_NOTIFY_CONFIG) {
    const prevRaw = lastDashboardCounts[bucket]?.[label];
    const currRaw = result[bucket]?.[label];
    const prev = parseLeadingCount(prevRaw);
    const curr = parseLeadingCount(currRaw);
    if (prev != null && curr != null && curr > prev) {
      console.log(`[PortalPet] ${title} "${label}" 증가 감지: ${prevRaw} -> ${currRaw}`);
      if (Notification.isSupported()) {
        // (수정) 사용자 요청 - 이전 값/화살표 없이 현재 결재 건수만 표시.
        new Notification({
          title: `${title} - 새로운 건이 있습니다`,
          body: `${label}: ${currRaw}`,
        }).show();
      }
    }
  }
  lastDashboardCounts = result;
}

/**
 * (임시/테스트용) 실제 로그인/포털 접속 없이 트레이 메뉴 클릭 한 번으로 "배지 증가 -> 알림" 흐름
 * 전체를 확인할 수 있게 만든 함수. lastDashboardCounts를 임의의 기준값으로 덮어쓴 뒤, 그보다
 * 큰 임의 값으로 notifyDashboardIncreases를 호출해 실제 알림 로직(Notification.isSupported()
 * 체크, 메시지 문구 등)을 그대로 타게 한다. 패널이 열려 있으면 배지도 같이 임의 값으로 바뀌는
 * 걸 볼 수 있도록 'portal-dashboard-updated'도 같이 보낸다. 테스트가 끝나면 다음 정기/수동
 * 확인이 실제 값으로 lastDashboardCounts를 다시 덮어써서 자연히 정상 상태로 돌아온다.
 */
function buildFakeDashboardResult({ neis, edufine, edmgr }) {
  return {
    ok: true,
    neis: { '미결/협조함': String(neis) },
    edufine: { '결재(긴급)': `${edufine}(0)` },
    edmgr: { '내부승인(처리)': String(edmgr) },
  };
}

function testDashboardNotification() {
  console.log('[PortalPet] 알림 테스트: 임의 값으로 증가 알림 미리보기');
  const before = buildFakeDashboardResult({ neis: 0, edufine: 0, edmgr: 0 });
  const after = buildFakeDashboardResult({ neis: 2, edufine: 1, edmgr: 3 });
  lastDashboardCounts = before; // 기준값을 임의로 세팅(테스트용 - 실제 값을 일시적으로 덮어씀)
  notifyDashboardIncreases(after);
  if (win && !win.isDestroyed()) win.webContents.send('portal-dashboard-updated', after); // 패널 배지도 같이 확인 가능
}

async function runDashboardRefresh() {
  const config = credentialStore.loadConfig();
  if (!(config.subdomain || config.region)) return;
  if (config.autoLogin === false || !config.encryptedPasswordBase64) return;

  const subdomain = REGIONS[config.region] || config.subdomain;
  let password;
  try {
    password = credentialStore.decryptPassword(config.encryptedPasswordBase64);
  } catch (err) {
    if (!isPasswordUnreadable(err)) throw err;
    handlePasswordUnreadable(err);
    return;
  }

  try {
    console.log('[PortalPet] 결재 현황 자동 확인 실행...');
    const result = await loginEngine.checkPortalDashboard(subdomain, password, config.browserProfile || null, config.browserChannel || 'chrome', {
      certUserName: config.certUserName || '',
      popupAutoCloseEnabled: config.popupAutoCloseEnabled !== false,
    });
    notifyDashboardIncreases(result);
    if (win && !win.isDestroyed()) win.webContents.send('portal-dashboard-updated', result);
  } catch (err) {
    console.error('[PortalPet] 결재 현황 자동 확인 실패:', err);
  }
}

// ===== 교외체험학습신청서관리/보고서관리 접수대기/미상신 건수 자동 확인(배지) =====
// (신규, 사용자 요청) 결재 현황 자동 확인과 원리는 같지만, 나이스 화면 안으로 실제 이동해야
// 하는 무거운 작업이라(로그인 + 역할 탭 + 메가메뉴 + 사이드바 리프까지) 별도로 켜고 끌 수 있게
// 분리한다.
// (수정, 사용자 재현: 로그인 화면 탭이 계속 늘어남 - "심각한 문제라고 생각해") 원래 15분마다
// 하루 종일(심야 포함) 확인했는데, 그러다 나이스 세션이 자주 끊겨 매번 새 탭을 열게 되면서
// 탭이 수십 개씩 쌓였다. 사용자 요청대로 분 단위 주기를 없애고, 하루 두 번(설정 화면에서 지정한
// 시각, 기본 08:50/15:00) 정해진 시각에만 확인하도록 바꿔 노출 빈도 자체를 줄인다. (신규, 사용자
// 요청) 두 시각은 하드코딩이 아니라 config.fieldTripCheckTime1/2에서 읽는다.
function msUntilNextFieldTripCheck(config) {
  const now = new Date();
  const times = [
    parseHHMM(config.fieldTripCheckTime1) || { hour: 8, minute: 50 },
    parseHHMM(config.fieldTripCheckTime2) || { hour: 15, minute: 0 },
  ];
  let next = null;
  for (const { hour, minute } of times) {
    const candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0);
    if (candidate <= now) candidate.setDate(candidate.getDate() + 1);
    if (next === null || candidate < next) next = candidate;
  }
  return next.getTime() - now.getTime();
}

// (버그 수정, 사용자 재현: 체험보고서가 "접수대기/미상신"인데 배지가 0으로 남아 알림이 안 옴)
// 하루 두 번만 확인하다 보니, 그 시각에 한 번 실패하면(실측 로그 2026-10-01 08:50 - 밤새 세션이
// 끊겨 재로그인하던 중 "Target page, context or browser has been closed"로 실패) 다음 정해진
// 시각(15:00)까지 6시간 넘게 아무 확인도 하지 않아 그 사이 들어온 건을 놓쳤다. 확인이 실패하거나
// 값을 신뢰할 수 없으면(null) 짧은 간격으로 몇 번 다시 시도한다 - 컨텍스트가 닫힌 경우 엔진이
// 다음 호출에서 브라우저를 새로 띄우므로 재시도로 복구된다. 다음 정규 시각이 더 가까우면 그걸 따른다.
const FIELD_TRIP_RETRY_DELAYS_MS = [2 * 60 * 1000, 10 * 60 * 1000, 30 * 60 * 1000];

function fieldTripNextDelay(config, retryAttempt, label) {
  const regularDelay = msUntilNextFieldTripCheck(config);
  const retryDelay = retryAttempt > 0 ? FIELD_TRIP_RETRY_DELAYS_MS[retryAttempt - 1] : null;
  if (retryDelay != null && retryDelay < regularDelay) {
    console.log(`[PortalPet] ${label} 직전 확인 실패 - ${Math.round(retryDelay / 60000)}분 후 재시도(${retryAttempt}/${FIELD_TRIP_RETRY_DELAYS_MS.length})`);
    return { delay: retryDelay, retryAttempt };
  }
  console.log(`[PortalPet] ${label} 다음 자동 확인까지 ${Math.round(regularDelay / 60000)}분 남음(매일 ${config.fieldTripCheckTime1 || '08:50'}, ${config.fieldTripCheckTime2 || '15:00'})`);
  return { delay: regularDelay, retryAttempt: 0 };
}

function nextFieldTripRetryAttempt(succeeded, retryAttempt) {
  if (succeeded) return 0;
  return retryAttempt < FIELD_TRIP_RETRY_DELAYS_MS.length ? retryAttempt + 1 : 0;
}

// 자동 확인은 저장된 비밀번호로 자동 로그인할 수 있을 때만 돈다. 수동 새로고침(manual)은
// refresh-portal-dashboard와 같은 기준 - autoLogin이 꺼져 있어도 사용자가 화면 앞에 있으니
// null(직접 입력 대기)로 진행한다. 진행하면 안 되는 경우 undefined.
function resolveFieldTripPassword(config, manual) {
  const autoLogin = config.autoLogin !== false;
  if (autoLogin && config.encryptedPasswordBase64) {
    try {
      return credentialStore.decryptPassword(config.encryptedPasswordBase64);
    } catch (err) {
      if (!isPasswordUnreadable(err)) throw err;
      handlePasswordUnreadable(err, { force: manual });
      return undefined; // 진행하지 않음
    }
  }
  if (manual && !autoLogin) return null;
  return undefined;
}

let fieldTripApplyTimer = null;
let lastFieldTripApplyPendingCount = null; // 직전 확인값 - 늘어났을 때만 알림

function scheduleFieldTripApplyRefresh(retryAttempt = 0) {
  if (fieldTripApplyTimer) { clearTimeout(fieldTripApplyTimer); fieldTripApplyTimer = null; }

  const config = credentialStore.loadConfig();
  if (config.fieldTripApplyAutoRefresh !== true) {
    console.log('[PortalPet] 교외체험학습신청서관리 자동 확인 꺼짐 - 스케줄 안 함');
    return;
  }
  if (!(config.subdomain || config.region)) return;
  if (config.autoLogin === false || !config.encryptedPasswordBase64) return;

  const next = fieldTripNextDelay(config, retryAttempt, '교외체험학습신청서관리');
  fieldTripApplyTimer = setTimeout(async () => {
    const succeeded = await runFieldTripApplyRefresh();
    // 다음 예정 시각으로 재예약(실패했으면 짧은 간격 재시도 우선)
    scheduleFieldTripApplyRefresh(nextFieldTripRetryAttempt(succeeded, next.retryAttempt));
  }, next.delay);
}

function notifyFieldTripApplyIncrease(count) {
  if (count == null) return;
  if (lastFieldTripApplyPendingCount == null) {
    lastFieldTripApplyPendingCount = count;
    return;
  }
  if (count > lastFieldTripApplyPendingCount) {
    console.log(`[PortalPet] 교외체험학습신청서관리 접수대기/미상신 증가 감지: ${lastFieldTripApplyPendingCount} -> ${count}`);
    if (Notification.isSupported()) {
      new Notification({
        title: '교외체험학습 신청서 - 확인할 건이 있습니다',
        body: `접수대기 · 미상신: ${count}건`,
      }).show();
    }
  }
  lastFieldTripApplyPendingCount = count;
}

async function runFieldTripApplyRefresh({ manual = false } = {}) {
  const config = credentialStore.loadConfig();
  if (!(config.subdomain || config.region)) return false;
  const password = resolveFieldTripPassword(config, manual);
  if (password === undefined) return false;

  const subdomain = REGIONS[config.region] || config.subdomain;

  try {
    console.log(`[PortalPet] 교외체험학습신청서관리 ${manual ? '수동 새로고침' : '자동 확인'} 실행...`);
    const result = await loginEngine.checkFieldTripApplyPending(subdomain, password, config.browserProfile || null, config.browserChannel || 'chrome', {
      neisRoleLabel: resolveNeisRoleLabel(config),
      certUserName: config.certUserName || '',
      popupAutoCloseEnabled: config.popupAutoCloseEnabled !== false,
    });
    // (버그 수정, 사용자 재현: "3건인데 배지에는 17건(전체)로 나옴") pendingCount가 null이면
    // 나이스 쪽 필터 적용이 실패해 값을 신뢰할 수 없다는 뜻(loginEngine 쪽에서 이미 걸러줌) -
    // 이번 확인은 그냥 건너뛰고 배지는 마지막으로 성공했던 값을 그대로 유지한다(잘못된 값으로
    // 덮어쓰지 않음).
    if (result?.ok && result.pendingCount != null) {
      notifyFieldTripApplyIncrease(result.pendingCount);
      if (win && !win.isDestroyed()) win.webContents.send('field-trip-apply-updated', result);
      return true;
    }
    if (result?.ok) {
      console.log('[PortalPet] 교외체험학습신청서관리 - 이번 확인 값을 신뢰할 수 없어 배지는 그대로 둠');
    }
    return false;
  } catch (err) {
    console.error('[PortalPet] 교외체험학습신청서관리 자동 확인 실패:', err);
    return false;
  }
}

// ===== 교외체험학습보고서관리 접수대기/미상신 건수 자동 확인(배지) =====
// 신청서관리와 동일한 패턴(config.fieldTripCheckTime1/2에 지정된 시각)으로 켜고 끌 수 있다.
// 다만 이 화면은 상태 필드 이름이 "접수상태"가 아니라 "처리상태"라
// loginEngine.checkFieldTripReportPending에서 그 차이를 흡수한다(실측 확인, 2026-08-06).
let fieldTripReportTimer = null;
let lastFieldTripReportPendingCount = null;

function scheduleFieldTripReportRefresh(retryAttempt = 0) {
  if (fieldTripReportTimer) { clearTimeout(fieldTripReportTimer); fieldTripReportTimer = null; }

  const config = credentialStore.loadConfig();
  if (config.fieldTripReportAutoRefresh !== true) {
    console.log('[PortalPet] 교외체험학습보고서관리 자동 확인 꺼짐 - 스케줄 안 함');
    return;
  }
  if (!(config.subdomain || config.region)) return;
  if (config.autoLogin === false || !config.encryptedPasswordBase64) return;

  const next = fieldTripNextDelay(config, retryAttempt, '교외체험학습보고서관리');
  fieldTripReportTimer = setTimeout(async () => {
    const succeeded = await runFieldTripReportRefresh();
    // 다음 예정 시각으로 재예약(실패했으면 짧은 간격 재시도 우선)
    scheduleFieldTripReportRefresh(nextFieldTripRetryAttempt(succeeded, next.retryAttempt));
  }, next.delay);
}

function notifyFieldTripReportIncrease(count) {
  if (count == null) return;
  if (lastFieldTripReportPendingCount == null) {
    lastFieldTripReportPendingCount = count;
    return;
  }
  if (count > lastFieldTripReportPendingCount) {
    console.log(`[PortalPet] 교외체험학습보고서관리 접수대기/미상신 증가 감지: ${lastFieldTripReportPendingCount} -> ${count}`);
    if (Notification.isSupported()) {
      new Notification({
        title: '교외체험학습 보고서 - 확인할 건이 있습니다',
        body: `접수대기 · 미상신: ${count}건`,
      }).show();
    }
  }
  lastFieldTripReportPendingCount = count;
}

async function runFieldTripReportRefresh({ manual = false } = {}) {
  const config = credentialStore.loadConfig();
  if (!(config.subdomain || config.region)) return false;
  const password = resolveFieldTripPassword(config, manual);
  if (password === undefined) return false;

  const subdomain = REGIONS[config.region] || config.subdomain;

  try {
    console.log(`[PortalPet] 교외체험학습보고서관리 ${manual ? '수동 새로고침' : '자동 확인'} 실행...`);
    const result = await loginEngine.checkFieldTripReportPending(subdomain, password, config.browserProfile || null, config.browserChannel || 'chrome', {
      neisRoleLabel: resolveNeisRoleLabel(config),
      certUserName: config.certUserName || '',
      popupAutoCloseEnabled: config.popupAutoCloseEnabled !== false,
    });
    if (result?.ok && result.pendingCount != null) {
      notifyFieldTripReportIncrease(result.pendingCount);
      if (win && !win.isDestroyed()) win.webContents.send('field-trip-report-updated', result);
      return true;
    }
    if (result?.ok) {
      console.log('[PortalPet] 교외체험학습보고서관리 - 이번 확인 값을 신뢰할 수 없어 배지는 그대로 둠');
    }
    return false;
  } catch (err) {
    console.error('[PortalPet] 교외체험학습보고서관리 자동 확인 실패:', err);
    return false;
  }
}

// 패널의 새로고침 버튼 클릭 시 - 정기 자동 확인과 별개로 사용자가 원하는 시점에 즉시 확인.
// autoLogin이 꺼져 있어도(수동 입력 모드) 여기서는 사용자가 지금 화면 앞에 있다고 볼 수 있어
// 자동 확인 스케줄러와 달리 막지 않는다 - 필요하면 completeCertLoginIfNeeded가 알아서 인증서
// 창을 앞으로 가져와 입력을 기다린다.
ipcMain.handle('refresh-portal-dashboard', async () => {
  const config = credentialStore.loadConfig();
  if (!(config.subdomain || config.region)) return { ok: false, error: 'not-configured' };
  const autoLogin = config.autoLogin !== false;
  if (autoLogin && !config.encryptedPasswordBase64) return { ok: false, error: 'not-configured' };
  const subdomain = REGIONS[config.region] || config.subdomain;
  let password = null;
  if (autoLogin && config.encryptedPasswordBase64) {
    try {
      password = credentialStore.decryptPassword(config.encryptedPasswordBase64);
    } catch (err) {
      if (!isPasswordUnreadable(err)) throw err;
      handlePasswordUnreadable(err, { force: true });
      return { ok: false, error: err.message };
    }
  }
  try {
    const result = await loginEngine.checkPortalDashboard(subdomain, password, config.browserProfile || null, config.browserChannel || 'chrome', {
      certUserName: config.certUserName || '',
      popupAutoCloseEnabled: config.popupAutoCloseEnabled !== false,
    });
    notifyDashboardIncreases(result); // 수동 새로고침도 정기 확인과 동일하게 증가분 알림 대상에 포함
    // (신규, 사용자 요청) 수동 새로고침 시 체험신청서/체험보고서 현황도 함께 조회해 배지를 갱신한다.
    // 나이스 화면 안까지 들어가는 무거운 작업이라 결재 현황 배지는 먼저 이벤트로 반영하고, 자동
    // 확인을 켜 둔 항목만(권한 없는 역할에서 매번 실패하지 않도록) 이어서 조회한다. 각 결과는
    // field-trip-*-updated 이벤트로 배지에 반영되고, 버튼은 이게 끝날 때까지 돌아간다.
    if (win && !win.isDestroyed()) win.webContents.send('portal-dashboard-updated', result);
    if (config.fieldTripApplyAutoRefresh === true) await runFieldTripApplyRefresh({ manual: true });
    if (config.fieldTripReportAutoRefresh === true) await runFieldTripReportRefresh({ manual: true });
    return result;
  } catch (err) {
    console.error('[PortalPet] refresh-portal-dashboard failed:', err);
    return { ok: false, error: toUserFacingError(err) };
  }
});

// (버그 수정, 사용자 재현 2026-10-01: 평소 쓰던 크롬 프로필을 고르면 about:blank 탭만 계속 쌓임)
// 크롬은 같은 User Data 폴더를 프로세스 하나만 쓸 수 있어, 평소 크롬이 켜져 있으면 PortalPet이 띄운
// 크롬이 "기존 브라우저 세션에서 여는 중"으로 빈 탭만 넘기고 바로 종료된다 - 그 뒤 재시도할 때마다
// 빈 탭이 하나씩 늘었다. 크롬을 꺼도 크롬 136+는 기본 User Data 폴더의 원격 디버깅(Playwright가
// 브라우저를 조종하는 통로)을 보안상 막아 동작하지 않는다. 그래서 평소 쓰던 프로필 선택 기능을
// 없앴고, 예전에 그걸 골라 둔 설정은 시작할 때 전용 프로필로 바꾸고 한 번 알린다.
function migrateBrowserProfileToDedicated() {
  const config = credentialStore.loadConfig();
  if (!config.browserProfile) return;
  console.log('[PortalPet] 평소 쓰던 브라우저 프로필 설정을 PortalPet 전용 프로필로 전환:', config.browserProfile.folder);
  config.browserProfile = null;
  credentialStore.saveConfig(config);
  if (Notification.isSupported()) {
    new Notification({
      title: 'PortalPet 전용 프로필로 전환했습니다',
      body: '크롬·엣지 보안 정책상 평소 쓰던 프로필로는 자동 로그인을 할 수 없어 전용 프로필을 사용합니다. 처음 한 번은 인증서 로그인과 보안프로그램 안내가 다시 뜰 수 있습니다.',
    }).show();
  }
}

app.whenReady().then(async () => {
  migrateBrowserProfileToDedicated();
  createWindow();
  createTray();
  startDialogSuppressor(); // K-에듀파인 WXSClient의 "웹 페이지 메시지" 확인창 자동 취소
  // (신규, 사용자 요청: "지난번 패치 때 업데이트 나온 줄 몰랐다") 프로그램 정보 창에서 직접
  // 눌러야만 확인되던 새 버전 확인을 시작할 때 한 번 조용히(showResultDialog:false - 최신
  // 버전이면 아무 알림도 안 띄우고, 새 버전이 있을 때만 자동으로 안내창을 띄움) 실행한다.
  // 실패하면(네트워크 아직 안 붙음 등) 30초 뒤 한 번 더 조용히 재시도한다. 네트워크 확인이라
  // 다른 시작 작업을 막지 않도록 await하지 않는다.
  checkForUpdatesOnStartup();

  const config = credentialStore.loadConfig();
  if (!config.encryptedPasswordBase64) {
    openSetupWindow(); // 최초 실행 시 바로 설정 창 띄우기
  } else {
    // (수정) 예전엔 이걸 await 없이 던져두고 바로 scheduleDashboardRefresh()를 불렀는데,
    // scheduleDashboardRefresh 쪽의 "즉시 1회 확인"(runDashboardRefresh)이 taskQueue에 먼저
    // 등록되는 경우가 있어(둘 다 첫 await 이전엔 동기 실행이라 타이밍에 따라 순서가 갈림 -
    // 실측 확인: 사용자 콘솔 로그) 결재 현황 확인이 먼저 포털 홈 탭을 차지해버리고, 뒤이어
    // 실행되는 메신저(gone_msg)가 "이미 다른 화면(포털 홈)이 사용 중"으로 판단돼 새 탭에서
    // 열리는 문제가 있었다(사용자 요청: "메신저와 일정 탭은 현재 창에서 열리도록"). 메신저/일정
    // 자동 실행을 먼저 완전히 끝낸 뒤에 결재 현황 확인을 시작하도록 순서를 명시적으로 고정한다 -
    // 그러면 아직 아무 탭도 없는 상태에서 메신저가 먼저 원래 탭을 그대로 쓰고, 일정도 같은
    // G-ONE 그룹이라 그 탭을 이어 쓴다. 결재 현황 확인은 그 다음에 필요하면 별도 탭을 연다.
    await runStartupAutoLaunch();
  }
  scheduleDashboardRefresh();
  scheduleSessionKeepAlive();
  scheduleFieldTripApplyRefresh();
  scheduleFieldTripReportRefresh();
});

app.on('window-all-closed', () => {
  // 트레이 상주 앱이므로 창이 닫혀도 종료하지 않음 (macOS 관례와 무관하게 통일)
});

app.on('will-quit', () => {
  stopDialogSuppressor();
  if (dashboardTimer) clearInterval(dashboardTimer);
  if (fieldTripApplyTimer) clearInterval(fieldTripApplyTimer);
  if (fieldTripReportTimer) clearInterval(fieldTripReportTimer);
});
