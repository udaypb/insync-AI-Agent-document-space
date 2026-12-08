import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as s3 from 'aws-cdk-lib/aws-s3';

import { DockerImageAsset } from 'aws-cdk-lib/aws-ecr-assets';

export interface ServiceStackProps extends cdk.StackProps {
  readonly vpc: ec2.IVpc;
  readonly metadataTable: dynamodb.ITable;
  readonly snapshotBucket: s3.IBucket;
  readonly containerImages: Record<'api' | 'sync' | 'mcp' | 'worker', DockerImageAsset>;
}

export class ServiceStack extends cdk.Stack {
  /** EC2 public DNS — used by WebStack to wire the backend origin in CloudFront */
  public readonly albDnsName: string;

  constructor(scope: Construct, id: string, props: ServiceStackProps) {
    super(scope, id, props);

    const { containerImages, metadataTable, snapshotBucket } = props;

    // ── Security Group ────────────────────────────────────────────────────────
    const sg = new ec2.SecurityGroup(this, 'InstanceSg', {
      vpc: props.vpc,
      description: 'InSync EC2 instance - HTTP, HTTPS, SSH',
      allowAllOutbound: true,
    });
    sg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(80), 'HTTP');
    sg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'HTTPS');
    sg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(22), 'SSH');

    // ── Instance Role ─────────────────────────────────────────────────────────
    const role = new iam.Role(this, 'InstanceRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore'),
      ],
    });
    metadataTable.grantReadWriteData(role);
    snapshotBucket.grantReadWrite(role);
    // Allow EC2 to pull images from the ECR repo where CDK assets are stored
    for (const image of Object.values(containerImages)) {
      image.repository.grantPull(role);
    }
    // ECR login requires these account-level permissions
    role.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['ecr:GetAuthorizationToken'],
      resources: ['*'],
    }));
    // Bootstrap script reads CloudFormation outputs to get image URIs, table name, bucket name
    role.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['cloudformation:DescribeStacks'],
      resources: ['*'],
    }));

    // ── UserData ──────────────────────────────────────────────────────────────
    const userData = ec2.UserData.forLinux();
    const region = cdk.Stack.of(this).region;
    const account = cdk.Stack.of(this).account;
    const ecrRegistry = `${account}.dkr.ecr.${region}.amazonaws.com`;

    userData.addCommands(
      // Install Docker, Docker Compose, and AWS CLI tools
      'dnf install -y docker',
      'systemctl enable --now docker',
      'curl -SL https://github.com/docker/compose/releases/latest/download/docker-compose-linux-x86_64 -o /usr/local/bin/docker-compose',
      'chmod +x /usr/local/bin/docker-compose',
      'mkdir -p /opt/insync',

      // On first boot: download and run the bootstrap script from S3.
      // The bootstrap script owns nginx.conf, docker-compose.yml, and container lifecycle.
      // On subsequent deploys, deploy.sh re-runs bootstrap via SSM — UserData is NOT re-run.
      `aws s3 cp s3://${snapshotBucket.bucketName}/scripts/bootstrap.sh /tmp/bootstrap.sh && bash /tmp/bootstrap.sh || true`,
    );

    // ── EC2 Instance (t2.micro — free tier eligible) ──────────────────────────
    const instance = new ec2.Instance(this, 'InsyncInstance', {
      vpc: props.vpc,
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T3, ec2.InstanceSize.MICRO),
      machineImage: ec2.MachineImage.latestAmazonLinux2023(),
      securityGroup: sg,
      role,
      userData,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      associatePublicIpAddress: true,
    });

    // ── Elastic IP ────────────────────────────────────────────────────────────
    // Without a stable public address, every instance stop/start (or replacement)
    // reassigns the auto-assigned public IP/DNS, silently breaking anything wired
    // to the old value (CloudFront origin, MCP client configs, DNS records). The EIP pins
    // both the public IP and the derived public DNS name across stop/start.
    const eip = new ec2.CfnEIP(this, 'InstanceEip', {
      domain: 'vpc',
      instanceId: instance.instanceId,
    });

    // With the EIP associated, instancePublicDnsName resolves to the EIP's stable
    // DNS, so the CloudFront origin (wired via albDnsName) no longer drifts.
    this.albDnsName = instance.instancePublicDnsName;

    new cdk.CfnOutput(this, 'InstancePublicDns', {
      value: instance.instancePublicDnsName,
      description: 'InSync EC2 public DNS (backend origin for CloudFront)',
    });

    new cdk.CfnOutput(this, 'InstanceElasticIp', {
      value: eip.ref,
      description: 'InSync EC2 stable Elastic IP',
    });
  }
}
