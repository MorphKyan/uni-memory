import { createApp } from 'vue';
import { createRouter, createWebHistory, RouterView } from 'vue-router';
import Journal from './pages/Journal.vue';
import './journal.css';

const router = createRouter({
  history: createWebHistory('/journal/'),
  routes: [{ path: '/', component: Journal }],
});

createApp(RouterView).use(router).mount('#app');
