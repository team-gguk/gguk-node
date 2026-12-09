/**
 * 홈서버 개발 API용. 서비스 계정 키는 Pulumi로 만들지 않는다(키가 상태 파일에 남는다).
 * 적용 후 콘솔에서 발급한다. fcm 롤은 프로젝트 단위라 운영 앱 사용자에게도 발송할 수 있으므로 키를 잘 보관한다.
 */
import * as gcp from "@pulumi/gcp";
import * as pulumi from "@pulumi/pulumi";
import { cloudTasksMaxAttempts, prefix, project, region } from "@/config";
import { enabledServices } from "@/resources/apis";
import {
  placeImagesLocalBucket,
  placeVideosLocalBucket,
} from "@/resources/storage";
import { taskInvokerServiceAccount } from "@/resources/tasks";

// 홈서버 개발 API가 쓰는 SA. 운영 Cloud Run 런타임 SA와 분리해 권한 범위를 개발용으로 한정한다.
export const devHomeServerServiceAccount = new gcp.serviceaccount.Account(
  `${prefix}-dev-homeserver`,
  {
    accountId: `${prefix}-dev-homeserver`,
    displayName: `${prefix} dev home server`,
  },
);

// 개발 API가 운영 큐를 건드리지 않도록 별도 큐를 둔다. 운영 큐와 retry 값은 같게 맞춘다.
export const devPlaceExtractionQueue = new gcp.cloudtasks.Queue(
  `${prefix}-dev-place-extraction`,
  {
    name: `${prefix}-dev-place-extraction`,
    location: region,
    rateLimits: {
      maxDispatchesPerSecond: 1,
      maxConcurrentDispatches: 1,
    },
    retryConfig: {
      maxAttempts: cloudTasksMaxAttempts,
      minBackoff: "10s",
      maxBackoff: "300s",
      maxDoublings: 4,
      maxRetryDuration: "0s",
    },
  },
  { dependsOn: enabledServices },
);

// 개발 큐에만 태스크를 적재할 수 있도록. 운영 큐에는 권한을 주지 않는다.
new gcp.cloudtasks.QueueIamMember(
  `${prefix}-dev-homeserver-place-extraction-enqueuer`,
  {
    name: devPlaceExtractionQueue.name,
    location: region,
    project,
    role: "roles/cloudtasks.enqueuer",
    member: pulumi.interpolate`serviceAccount:${devHomeServerServiceAccount.email}`,
  },
);

// 태스크에 tasks-invoker SA 신원(OIDC)을 붙이려면 그 SA에 대한 actAs 권한이 필요하다.
new gcp.serviceaccount.IAMMember(
  `${prefix}-dev-homeserver-tasks-invoker-actas`,
  {
    serviceAccountId: taskInvokerServiceAccount.name,
    role: "roles/iam.serviceAccountUser",
    member: pulumi.interpolate`serviceAccount:${devHomeServerServiceAccount.email}`,
  },
);

// Vertex Gemini 호출용.
new gcp.projects.IAMMember(`${prefix}-dev-homeserver-vertex-user`, {
  project,
  role: "roles/aiplatform.user",
  member: pulumi.interpolate`serviceAccount:${devHomeServerServiceAccount.email}`,
});

// FCM 발송용. 프로젝트 단위 권한이라 운영 앱 사용자에게도 발송될 수 있다.
new gcp.projects.IAMMember(`${prefix}-dev-homeserver-fcm`, {
  project,
  role: "roles/firebasecloudmessaging.admin",
  member: pulumi.interpolate`serviceAccount:${devHomeServerServiceAccount.email}`,
});

// 로컬(개발) 버킷에만 읽고 쓰기를 준다. 운영(prod) 버킷에는 권한을 주지 않는다.
new gcp.storage.BucketIAMMember(
  `${prefix}-dev-homeserver-place-images-local-writer`,
  {
    bucket: placeImagesLocalBucket.name,
    role: "roles/storage.objectAdmin",
    member: pulumi.interpolate`serviceAccount:${devHomeServerServiceAccount.email}`,
  },
);

new gcp.storage.BucketIAMMember(
  `${prefix}-dev-homeserver-place-videos-local-writer`,
  {
    bucket: placeVideosLocalBucket.name,
    role: "roles/storage.objectAdmin",
    member: pulumi.interpolate`serviceAccount:${devHomeServerServiceAccount.email}`,
  },
);
