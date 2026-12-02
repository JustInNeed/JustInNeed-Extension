<p align="center">
  <a href="https://just-in-need-fe.vercel.app/" target="_blank" rel="noreferrer noopener">
    <img width="120" alt="JustInNeed 로고" src=".github/assets/logo.svg">
  </a>
</p>

<h2 align="center">JustInNeed</h2>

<p align="center">
  웹에서 읽은 글을 <strong>나중에 다시 찾아볼 수 있게</strong> 정리해 주는 <strong>Chrome 확장 프로그램</strong>이에요.
</p>

<p align="center">
  <a href="https://just-in-need-fe.vercel.app/" target="_blank" rel="noreferrer noopener"><img alt="JustInNeed 웹사이트" src="https://img.shields.io/badge/Website-4db02e.svg?&style=for-the-badge&logo=googlechrome&logoColor=white"></a>
  <a href="https://just-in-need-fe.vercel.app/privacy" target="_blank" rel="noreferrer noopener"><img alt="개인정보처리방침" src="https://img.shields.io/badge/Privacy-4db02e.svg?&style=for-the-badge&logo=shieldsdotio&logoColor=white"></a>
  <a href="https://github.com/JustInNeed/JustInNeed-Extension/issues/new/choose" target="_blank" rel="noreferrer noopener"><img alt="오류 신고" src="https://img.shields.io/badge/Report_a_bug-4db02e.svg?&style=for-the-badge&logo=github&logoColor=white"></a>
</p>

<br/>

<p align="center">
  기록을 켜고 글을 읽으면, 방문한 페이지와 <strong>집중해서 읽은 부분</strong>을 바탕으로 읽기 세션을 만들어요.<br/>
  분석이 끝나면 JustInNeed 웹에서 방문한 페이지 목록, <strong>요약</strong>, <strong>마인드맵</strong>을 볼 수 있어요.
</p>

<br/>

## 사용 방법

1. Chrome에서 JustInNeed 아이콘을 열고 **로그인하러 가기**를 눌러요.
2. 읽을 페이지에서 확장 프로그램의 **기록 시작**을 눌러요.
3. 읽기를 마치면 **기록 정지**를 눌러요.
4. **웹에서 내 기록 보기**를 눌러 세션을 열어요. 분석이 끝나면 요약과 마인드맵을 확인할 수 있어요.

Chrome 안에서 10분 동안 움직임이 없거나 Chrome 창을 벗어난 상태가 30분 이어지면 기록이 자동으로 멈춰요.

## 읽기 기록과 개인정보

기록 중에는 지원되는 페이지의 주소·제목·본문과 함께 화면에 보인 문단, 스크롤·커서 위치, 본문에서 선택하거나 복사한 글 등을 기록해요. 댓글 편집기나 문서 편집기에서 본문처럼 표시되는 글도 포함될 수 있어요. 기록하고 싶지 않은 사이트는 웹 설정의 **수집 제외 URL**에서 관리할 수 있어요.

읽기 기록은 약 30초마다 JustInNeed 서버로 전송해 분석해요. 요약과 마인드맵을 만들 때는 골라낸 본문, 글 제목, 검색어, 집중 점수를 OpenAI API로 보내요.

## 소스에서 설치하기

데스크톱 Chrome, Git, Bash, Python 3가 필요해요.

```bash
git clone https://github.com/JustInNeed/JustInNeed-Extension.git
cd JustInNeed-Extension
bash build.command service
```

1. Chrome 주소창에서 `chrome://extensions`를 열어요.
2. 오른쪽 위의 **개발자 모드**를 켜요.
3. **압축해제된 확장 프로그램을 로드합니다**를 누르고, 방금 생성된 **`build/service/`** 폴더를 골라요.
4. 설치하기 전에 열어 둔 페이지에서 기록하려면 그 탭을 새로고침해요.

## 개발

`build.command`는 공통 기록 엔진인 [`recorder-core/`](recorder-core/)와 버전별 코드를 합쳐 `build/` 아래에 설치 가능한 확장 프로그램을 만들어요.

| 빌드 명령 | 결과 폴더 | 용도 |
| --- | --- | --- |
| `bash build.command service` | `build/service/` | 운영 웹·API에 연결하는 버전 |
| `bash build.command service-dev` | `build/service-dev/` | 로컬 웹(`localhost:3000`)과 API(`localhost:8080`)에 연결하는 버전 |
| `bash build.command data-collect` | `build/data-collect/` | 글 하나를 기록하고 파일로 내보내는 버전 |
| `bash build.command data-collect-multi` | `build/data-collect-multi/` | 여러 글을 한 세션에 기록하고 파일로 내보내는 버전 |

`service`와 `service-dev`는 같은 확장 ID를 사용하므로 Chrome에는 둘 중 하나만 로드해요. 코드를 수정한 뒤에는 다시 빌드하고 `chrome://extensions`에서 확장 프로그램을 새로고침해요.

- [`recorder-core/`](recorder-core/)에서 페이지 본문 추출, 읽기 행동 기록, 브라우저 저장을 처리해요.
- [`service/`](service/)에 로그인, 팝업, 서버 전송 코드가 있어요.
- [`test/`](test/)에는 동작을 확인할 테스트 페이지가 있고, [`tools/`](tools/)에는 기록을 검사하는 스크립트가 있어요.

### 테스트

아래 테스트는 이전 커밋의 코드와 비교해요. Git 이력을 포함해 복제한 저장소에서 Node.js로 실행할 수 있어요.

```bash
node tools/page-delta-check.js 300
node tools/frame-relay-check.js
```

첫 번째는 바뀐 문단만 전송해도 합친 기록이 같은지 확인해요. 두 번째는 페이지 안에 여러 프레임이 있을 때 본문 프레임을 고르는 동작과 프레임 간 메시지 전달을 확인해요.

## 관련 저장소와 오류 신고

- [JustInNeed-FE](https://github.com/JustInNeed/JustInNeed-FE) · 세션 목록, 요약, 마인드맵을 보여 주는 웹 앱
- [JustInNeed-BE](https://github.com/JustInNeed/JustInNeed-BE) · 로그인, 기록 수신, 세션 관리를 담당하는 서버

확장 프로그램에서 문제가 생기면 Chrome 버전과 문제가 생긴 단계를 알려 주세요. [GitHub 이슈 열기](https://github.com/JustInNeed/JustInNeed-Extension/issues/new/choose)
