/** The settings of the Slack app that CoC needs, as Slack's "From a manifest" page takes them. It acts as the person, not as a bot. */
export const SLACK_APP_MANIFEST = JSON.stringify({
    display_information: { name: 'CoC Messages' },
    oauth_config: {
        scopes: {
            user: [
                'channels:read', 'channels:history', 'channels:write',
                'groups:read', 'groups:history', 'groups:write',
                'im:read', 'im:history', 'im:write',
                'mpim:read', 'mpim:history', 'mpim:write',
                'chat:write', 'reactions:read', 'reactions:write',
                'files:read', 'files:write', 'users:read',
            ],
        },
    },
    settings: {
        event_subscriptions: {
            user_events: ['message.channels', 'message.groups', 'message.im', 'message.mpim', 'reaction_added', 'reaction_removed'],
        },
        socket_mode_enabled: true,
        org_deploy_enabled: false,
        token_rotation_enabled: false,
    },
}, null, 2);
