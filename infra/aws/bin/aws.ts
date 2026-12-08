#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { NetworkStack } from '../lib/network-stack';
import { DataStack } from '../lib/data-stack';
import { ServiceStack } from '../lib/service-stack';
import { WebStack } from '../lib/web-stack';

const app = new cdk.App();

const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION };

// 1. Network Stack (VPC — public subnets only, no NAT Gateway)
const networkStack = new NetworkStack(app, 'InsyncNetworkStack', { env });

// 2. Data Stack (DynamoDB, S3 — KeyDB runs in Docker Compose on the EC2 instance)
const dataStack = new DataStack(app, 'InsyncDataStack', { env });

// 3. Service Stack (single EC2 t2.micro running all services via Docker Compose)
const serviceStack = new ServiceStack(app, 'InsyncServiceStack', {
  env,
  vpc: networkStack.vpc,
  metadataTable: dataStack.metadataTable,
  snapshotBucket: dataStack.snapshotBucket,
  containerImages: dataStack.containerImages,
});
serviceStack.addDependency(dataStack);

// 4. Web Stack (CloudFront + S3 for static export, routes /api /ws /mcp to EC2)
const webStack = new WebStack(app, 'InsyncWebStack', {
  env,
  albDnsName: serviceStack.albDnsName,
});
webStack.addDependency(serviceStack);
