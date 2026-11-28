import { createApp } from 'vue';
import { createRouter, createWebHistory } from 'vue-router';
import App from './App.vue';
import './style.css';

const router = createRouter({
  history: createWebHistory('/admin/'),
  routes: [
    { path: '/', redirect: '/memories' },
    { path: '/memories', component: () => import('./pages/Memories.vue') },
    { path: '/clients', component: () => import('./pages/Clients.vue') },
    { path: '/status', component: () => import('./pages/Status.vue') },
    { path: '/audit', component: () => import('./pages/Audit.vue') },
  ],
});

createApp(App).use(router).mount('#app');
