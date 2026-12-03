import { CliError } from "./errors";

export interface S3Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
}

export function s3Credentials(
  env: Record<string, string | undefined> = process.env,
): S3Credentials {
  const { AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_REGION } = env;
  if (!AWS_ACCESS_KEY_ID || !AWS_SECRET_ACCESS_KEY) {
    throw new CliError(
      "S3 upload requires AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY environment variables",
    );
  }
  return {
    accessKeyId: AWS_ACCESS_KEY_ID,
    secretAccessKey: AWS_SECRET_ACCESS_KEY,
    region: AWS_REGION || "us-east-1",
  };
}
