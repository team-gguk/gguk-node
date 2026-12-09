import { authConfig } from "@/resources/auth";
import { service } from "@/resources/cloud-run";
import {
  devHomeServerServiceAccount,
  devPlaceExtractionQueue,
  devTasksInvokerServiceAccount,
} from "@/resources/dev-homeserver";
import { customDomain, inviteDomain } from "@/resources/hosting";
import { developer, serverServiceAccount } from "@/resources/identity";
import { dbKeepAliveJob, topCommentedReminderJob } from "@/resources/scheduler";
import { localEnvSecret, prodEnvSecret } from "@/resources/secrets";
import {
  placeImagesLocalBucket,
  placeImagesProdBucket,
  placeVideosLocalBucket,
  placeVideosProdBucket,
} from "@/resources/storage";
import {
  placeExtractionQueue,
  taskInvokerServiceAccount,
} from "@/resources/tasks";

export {
  infraServiceAccount as ciServiceAccount,
  workloadIdentityProvider,
} from "@/resources/ci";
export { repositoryUrl } from "@/resources/registry";

export const serviceUrl = service.uri;
export const developerEmail = developer.email;
export const serverServiceAccountEmail = serverServiceAccount.email;
export const prodEnvSecretId = prodEnvSecret.secretId;
export const localEnvSecretId = localEnvSecret.secretId;
export const dbKeepAliveJobName = dbKeepAliveJob.name;
export const topCommentedReminderJobName = topCommentedReminderJob.name;
export const placeExtractionQueueId = placeExtractionQueue.id;
export const taskInvokerServiceAccountEmail = taskInvokerServiceAccount.email;
export const devHomeServerServiceAccountEmail =
  devHomeServerServiceAccount.email;
export const devPlaceExtractionQueueId = devPlaceExtractionQueue.id;
export const devTasksInvokerServiceAccountEmail =
  devTasksInvokerServiceAccount.email;
export const placeImagesLocalBucketName = placeImagesLocalBucket.name;
export const placeImagesProdBucketName = placeImagesProdBucket.name;
export const placeVideosLocalBucketName = placeVideosLocalBucket.name;
export const placeVideosProdBucketName = placeVideosProdBucket.name;
export const customDomainDnsUpdates = customDomain.requiredDnsUpdates;
export const inviteDomainDnsUpdates = inviteDomain.requiredDnsUpdates;
export const anonymousAuthEnabled = authConfig.signIn.apply(
  (signIn) => signIn?.anonymous?.enabled ?? false,
);
