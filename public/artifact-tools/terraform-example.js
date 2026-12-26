const aws = 'registry.terraform.io/hashicorp/aws';
/** @param {string} address @param {object} change @param {object} [extra] */
function resource(address, change, extra = {}) {
  const [name, type] = address.replace(/\[.*?\]/g, '').split('.').reverse();
  const module = address.includes('module.') ? { module_address: address.slice(0, address.lastIndexOf(`.${type}.`)) } : {};
  return { address, ...module, mode: 'managed', type, name, provider_name: aws,
    change: { before: null, after: null, after_unknown: {}, before_sensitive: false, after_sensitive: false, ...change }, ...extra };
}
const references = (...names) => ({ references: names });
const database = { identifier: 'shop', engine: 'postgres', engine_version: '16.4', storage_encrypted: false, deletion_protection: false, skip_final_snapshot: true, password: 'example-password' };
const rule = port => ({ from_port: port, to_port: port, protocol: 'tcp', cidr_blocks: ['0.0.0.0/0'] });

/** A small shop: its database gets encryption, which AWS can only set on a new instance. */
export const plan = {
  format_version: '1.2', terraform_version: '1.9.8', timestamp: '2026-01-15T09:30:00Z', applyable: true, complete: true, errored: false,
  variables: { region: { value: 'eu-west-1' }, db_password: { value: 'example-password' } },
  resource_drift: [
    resource('aws_security_group.web', { actions: ['update'], before: { name: 'web', ingress: [rule(443)] }, after: { name: 'web', ingress: [rule(443), rule(22)] } }),
  ],
  resource_changes: [
    resource('module.data.aws_db_instance.main', { actions: ['delete', 'create'], before: { ...database, address: 'shop.old.example' }, after: { ...database, storage_encrypted: true },
      after_unknown: { address: true, id: true }, before_sensitive: { password: true }, after_sensitive: { password: true }, replace_paths: [['storage_encrypted']] }, { action_reason: 'replace_because_cannot_update' }),
    resource('module.data.aws_s3_bucket.exports["old"]', { actions: ['delete'], before: { bucket: 'shop-exports-old', force_destroy: true } }, { index: 'old', action_reason: 'delete_because_each_key' }),
    resource('aws_security_group.web', { actions: ['update'], before: { name: 'web', ingress: [rule(443), rule(22)] }, after: { name: 'web', ingress: [rule(443)] } }),
    resource('aws_ssm_parameter.db', { actions: ['update'], before: { name: '/shop/db', type: 'SecureString', value: 'postgres://shop:example-password@shop.old.example/shop' },
      after: { name: '/shop/db', type: 'SecureString' }, after_unknown: { value: true }, before_sensitive: { value: true }, after_sensitive: { value: true } }),
    resource('aws_instance.web[0]', { actions: ['no-op'], before: { ami: 'ami-0a1', instance_type: 't3.small' }, after: { ami: 'ami-0a1', instance_type: 't3.small' } }, { index: 0, previous_address: 'aws_instance.web' }),
    resource('aws_cloudwatch_log_group.web', { actions: ['update'], before: { name: '/shop/web', retention_in_days: 0 }, after: { name: '/shop/web', retention_in_days: 30 }, importing: { id: '/shop/web' } }),
  ],
  output_changes: {
    db_address: { actions: ['update'], before: 'shop.old.example', after_unknown: true, before_sensitive: false, after_sensitive: false },
    db_url: { actions: ['update'], before: 'postgres://shop:example-password@shop.old.example/shop', after_unknown: true, before_sensitive: true, after_sensitive: true },
  },
  checks: [{ address: { kind: 'check', name: 'certificate', to_display: 'check.certificate' }, status: 'fail', instances: [
    { address: { to_display: 'check.certificate' }, status: 'fail', problems: [{ message: 'The certificate expires in less than 14 days.' }] }] }],
  relevant_attributes: [{ resource: 'aws_security_group.web', attribute: ['id'] }],
  configuration: { root_module: {
    variables: { region: { default: 'eu-west-1' }, db_password: { sensitive: true } },
    outputs: { db_address: { expression: references('module.data.address', 'module.data') }, db_url: { sensitive: true, expression: references('module.data.address', 'module.data', 'var.db_password') } },
    resources: [
      { address: 'aws_security_group.web', mode: 'managed', type: 'aws_security_group', name: 'web', expressions: { name: { constant_value: 'web' } } },
      { address: 'aws_ssm_parameter.db', mode: 'managed', type: 'aws_ssm_parameter', name: 'db', expressions: { value: references('var.db_password', 'module.data.address', 'module.data') } },
      { address: 'aws_instance.web', mode: 'managed', type: 'aws_instance', name: 'web', expressions: { user_data: references('aws_ssm_parameter.db.name', 'aws_ssm_parameter.db') } },
    ],
    module_calls: { data: { source: './data', expressions: { password: references('var.db_password') }, module: {
      variables: { password: { sensitive: true } },
      outputs: { address: { expression: references('aws_db_instance.main.address', 'aws_db_instance.main') } },
      resources: [
        { address: 'aws_db_instance.main', mode: 'managed', type: 'aws_db_instance', name: 'main', expressions: { password: references('var.password') } },
        { address: 'aws_s3_bucket.exports', mode: 'managed', type: 'aws_s3_bucket', name: 'exports', for_each_expression: {} },
      ] } } },
  } },
};

/** The same plan after a review: the database keeps its old settings and the logs stay longer. */
export const secondPlan = {
  ...plan, resource_changes: plan.resource_changes.slice(1).map(item => item.type !== 'aws_cloudwatch_log_group' ? item
    : { ...item, change: { ...item.change, after: { name: '/shop/web', retention_in_days: 90 } } }),
};
