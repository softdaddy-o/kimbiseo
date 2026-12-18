# U1: 기한 없는 외부 grant가 드러나지 않는 구조 (#2089, 2026-12-18)

## 결론
- 원인(확인): grant 01MA0X9SBN01B5KGSEV1SH4PBY는 session grant(ttlSec 0, expiresAt null, etaMin 60, grantedAt 12-17T05:25Z, heartbeat 없음, run 없음).
- 자원 `pc`는 reclaimable이 없다(`config/resources.d/pc.json`). `reclaimDecision`의 첫 조건 `!reclaimable`에서 `exempt`로 끝난다. 그래서 etaMin을 22시간 넘겨도 자동 회수는 일어나지 않는다. 이것은 설계된 동작이다(unknown/exempt는 회수 안 함).
- 구조 결함: 드러내기가 없다. `kim machines`의 `overdue`는 `expiresAt`만 보고(reports/src/index.ts:541), session grant는 expiresAt이 null이라 영원히 overdue=false다. `occupancyOf`는 etaMin 기준 overdue를 이미 알지만(occupancy.ts:116) 호출자가 없다. 같은 사실(기한 초과)을 두 곳이 다르게 계산한다.

## 스키마 (새 필드·상태 없음)
| 이름 | 종류 | 정본 | 값 |
|---|---|---|---|
| lease.expiresAt, grantedAt, etaMin, heartbeatAt | 저장(기존) | resources leases | 변경 없음 |
| `leaseDueAt(lease)` | 파생(순수 함수) | reports/occupancy.ts | expiresAt이 있으면 그 값, 없고 grantedAt과 etaMin이 있으면 grantedAt+etaMin, 아니면 null |
| overdue | 파생 | `leaseDueAt < at` | boolean. 하나의 함수만 계산한다 |
| held 행 `dueAt` | 파생(표시) | 위 함수 | ISO 또는 null |

## 전이표
저장 상태 전이는 없다. 읽기만 바뀐다.
| 언제 | 누가 | 조건 | 결과 |
|---|---|---|---|
| `kim machines`·report·web이 held 행을 만들 때 | 읽기 경로(코드) | granted이고 leaseDueAt < now | overdue=true, 줄에 `OVERDUE since <dueAt>`과 heartbeat 없음 표시 |
| sweep 1b R11 | 매니저 | reclaimable 아님, 증거 unknown, protected | 기존대로 회수 안 함. 변경 없음(unknown은 자동 해제하지 않는다) |
| 소유자 회수 | 사용자 요청 | M8(U5) | 이번 단위 범위 밖 |

## 테스트
- leaseDueAt: expiresAt 우선, etaMin 대체, 둘 다 없으면 null.
- machines 행: session grant가 etaMin을 넘기면 overdue=true, 넘기지 않으면 false, expiresAt grant는 이전과 같다.
- occupancyOf overdue는 같은 함수를 쓴다(기존 테스트 유지).
