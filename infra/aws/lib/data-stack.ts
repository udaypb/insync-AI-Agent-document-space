import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { DockerImageAsset, Platform } from 'aws-cdk-lib/aws-ecr-assets';
import * as path from 'path';

// KeyDB (Redis-compatible) runs in Docker Compose on the EC2 instance —
// no managed cache service needed.

export class DataStack extends cdk.Stack {
  public readonly metadataTable: dynamodb.ITable;
  public readonly snapshotBucket: s3.IBucket;
  public readonly containerImages: Record<'api' | 'sync' | 'mcp' | 'worker', DockerImageAsset>;

  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const metadataTable = new dynamodb.Table(this, 'InsyncMetadataTable', {
      partitionKey: { name: 'PK', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'SK', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    metadataTable.addGlobalSecondaryIndex({
      indexName: 'OwnerIndex',
      partitionKey: { name: 'ownerId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'SK', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    metadataTable.addGlobalSecondaryIndex({
      indexName: 'ActorAuditIndex',
      partitionKey: { name: 'actorKey', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'timestamp', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    this.metadataTable = metadataTable;

    this.snapshotBucket = new s3.Bucket(this, 'InsyncSnapshotBucket', {
      versioned: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    // ── Docker Image Assets (built and pushed by CDK automatically) ────────
    const services = ['api', 'sync', 'mcp', 'worker'] as const;
    const images = {} as Record<typeof services[number], DockerImageAsset>;

    // We pass the repository root as the build context, and specify the specific Dockerfile.
    const repoRoot = path.join(__dirname, '../../..');

    for (const svc of services) {
      const asset = new DockerImageAsset(this, `${svc}Image`, {
        directory: repoRoot,
        file: `apps/${svc}/Dockerfile`,
        platform: Platform.LINUX_AMD64,
        exclude: ['**/cdk.out', '**/node_modules', '**/.git', '**/out', '**/.next', '**/target', '**/.venv', '**/__pycache__'],
      });
      images[svc] = asset;

      new cdk.CfnOutput(this, `${svc}ImageUri`, {
        value: asset.imageUri,
        description: `ECR Image URI for ${svc}`,
      });
    }

    this.containerImages = images;
  }
}
